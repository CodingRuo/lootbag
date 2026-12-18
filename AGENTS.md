# Lootbag

A dedicated game development asset library.

## Agent skills

### Issue tracker

Track issues on GitHub: https://github.com/CodingRuo/lootbag/issues (`gh issue`).

### Triage labels

Use the five standard triage roles as ticket status values.
See `docs/agents/triage-labels.md`.

### Domain docs

Use a single-context layout: root `GLOSSARY.md` and `docs/adr/`.
See `docs/agents/domain.md`.

## macOS releases via Cloudflare R2

Only publish when explicitly requested. On the Apple silicon release Mac,
use the dedicated rclone remote `lootbag-r2:` for the `lootbag-releases` bucket.
It reads credentials from macOS Keychain (`Lootbag-R2-Releases`). No browser
login is needed. Leave the separate `r2:` remote unchanged.

Run from the repository root with a version newer than the live feed.
Pass the remote name without the trailing colon in `R2_REMOTE`.

```sh
rclone lsf lootbag-r2:lootbag-releases --max-depth 1 --s3-no-check-bucket &&
scripts/release-macos.sh &&
R2_REMOTE=lootbag-r2 scripts/publish-macos.sh --publish &&
scripts/publish-macos.sh --verify
```

The build script signs and notarizes the app. The publisher verifies both
public archives before updating `latest.json` with `Cache-Control: no-store`.
Update the landing page download link only after `--verify` succeeds.
