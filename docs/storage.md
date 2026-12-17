# Storage and device sync

Lootbag starts locally. Choosing a remote store is opt-in per library. There is no Lootbag account.

| Selection in Speicher & Geräte | Authoritative asset storage | Shared catalog |
| --- | --- | --- |
| No setup | Local library | None |
| S3 | Your bucket | A versioned catalog object in your bucket |
| Sync server | Server data volume, with local copies on the importing device | Server data volume |
| S3 and sync server | Your bucket, reached directly by each device | Server data volume |

One catalog per hub and one standalone catalog per bucket. Use a dedicated private bucket and a separate empty library directory on each device. Select the same combination and endpoint on every device. Adding a hub to an existing standalone S3 library or changing targets in place is not supported. The two modes have separate catalog histories. The hub cannot grant or revoke access to the bucket.

## First connection

1. Open a library and choose **Speicher & Geräte** in the footer. For an existing remote library, first use **Neue Bibliothek** and choose an empty local directory.
2. For S3, select the primary storage option. Enter the endpoint without a path, bucket, region, access ID and secret. Select subdomain addressing only if your provider requires it. Each device needs its own credentials.
3. For device sync, enter the HTTPS address of your [own server](../sync-server/README.md) and its single-use invitation. Leave S3 unchecked to use the server disk for files.
4. Choose the download cache target and upload bandwidth in MB/s. Zero means no bandwidth cap. Select **Verbinden & abgleichen**. Wait for **Synchronisiert** before connecting another device.
5. On each additional machine, repeat the setup with an empty library and a fresh invitation. A populated remote catalog is never silently merged with an unrelated populated library.

The app stores access credentials and the device signing key in the macOS Keychain or Windows Credential Manager. The transfer journal is separate from the catalog in the OS app configuration directory. It is bound to the local path, the catalog file identity and the library marker. Copying an entire library does not copy its credentials. Keep a working device and a separate backup before moving a library.

## During use

- **Import** a directory into an S3-enabled library to queue a direct transfer. Leave the source available and unchanged until sync finishes. A missing or replaced source stops publication. Directory contents are not duplicated locally. ZIP and Unity packages still need enough local space for extraction. Existing imports are retained. External references stay on their original device.
- **Preview** a folder on the importing device during and after the upload, including while paused and after restarting. **Vorschau aus Quellordner** means Lootbag is reading the original files, including indexed model companions. The local transfer journal retains their paths and checks file identity, size and modification time on each new preview. A change to the synced file version invalidates the association. Moving or editing an original after upload leaves the S3 copy intact. Other devices use their own download cache.
- **Load for export** with **Datei laden** or **Paket mit Begleitdateien laden**. This also works if you no longer have the source folder. Lootbag prefers a downloaded copy when available. Previews from a source folder do not download data or count against the cache limit. Previously completed uploads without a saved local association continue to use on-demand downloads.
- **Watch** the small footer indicator. Open it for progress, speed, time remaining, pause, resume, retry and the most recent successful sync. Pausing stops new background work. In-flight requests can complete. Explicit downloads are independent. Transfers run while the app is running and resume after reopening the library.
- **Download** from the inspector when a file is absent. Models and image groups load their package to preserve companions. Download the needed packages before dragging assets out or exporting projects. Select a package and choose **Offline verfügbar machen** from the transfer panel to keep it. The cache target is soft. Pinned files, imported originals, modified files and downloads from the last five minutes are protected.
- **Edit** names, tags, licenses, saved searches and project assignments locally, including offline. The server is checked about every 30 seconds when healthy. A manual sync checks immediately. A three-way comparison uses the last common state. Independent rows merge. For supported metadata conflicts, choose a version in the panel. File-content conflicts and incompatible structural edits stop sync. Preserve both copies, reconcile the source changes, and retry.
- **Back up** the catalog and storage independently. The entire managed package including companions and recoverable trash is in scope. Clearing trash removes entries from the shared catalog. Unreferenced blocks are retained. No automatic remote garbage collection or permanent cloud erasure is provided. Disconnecting or revoking a device cannot recall a copy it already downloaded.

## S3 requirements

Use an existing private bucket with HTTPS. Only loopback endpoints may use HTTP. Requests use SigV4, SHA-256 checksums, GET, HEAD and PUT. A standalone S3 catalog also requires conditional writes with If-Match and If-None-Match. Restrict each device to object reads and writes under `lootbag/v1/` and the bucket permission needed to receive a missing-object response on the first HEAD. No object deletion, administrative or public-read permissions are needed. Do not put credentials in the endpoint URL.

Each object under `lootbag/v1/blocks/` is a SHA-256-addressed block of up to 16 MiB. Lootbag reassembles files using the catalog. Four concurrent senders share a bounded queue. Confirmed block hashes and partial file positions survive restarts. A small fixed test block verifies read and write access during setup. In standalone mode the compressed catalog is `lootbag/v1/catalog`. With a hub, back up its volume as well as the bucket. Recovering a bucket alone will not restore the hub's catalog.

Set appropriate retention and access controls at your storage provider. Data is protected in transit with HTTPS. Operators of the configured storage can read the stored contents. End-to-end encryption is not part of this version. Catalog limits are 64 MiB gzip-compressed and 256 MiB uncompressed. Very large numbers of small files increase object counts, transfer time and provider charges.

## Verification

Run the standard app checks from the repository root. For the hub, use Node 24 and run `LOOTBAG_INTEGRATION=1 node --test sync-server/server.test.mjs`. This creates an isolated loopback hub, grants two Rust clients access, checks content and conflict resolution and removes the test directory.

Run the optional S3 tests only against disposable, empty test buckets. Set LOOTBAG_TEST_S3, LOOTBAG_TEST_BUCKET, LOOTBAG_TEST_ACCESS and LOOTBAG_TEST_SECRET in the test process environment. Use a different bucket for each run. These tests write data and do not remove remote objects.

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib transfers::tests::live_two_devices -- --ignored
cargo test --manifest-path src-tauri/Cargo.toml --lib transfers::tests::interrupted_s3_upload -- --ignored
```
