# Lootbag Sync

Self-host one private library per instance. Node 24 and its built-in SQLite module are the only runtime requirements. The desktop app uses no account.

## Run on your own host

1. From this directory run `docker compose up -d --build`. The default port is bound to loopback only. Check it with `curl -fsS http://127.0.0.1:7465/health`.
2. Provide access over an authenticated SSH tunnel or an HTTPS reverse proxy on a private network. For a tunnel, run `ssh -N -L 127.0.0.1:7465:127.0.0.1:7465 user@host` on the desktop and use `http://127.0.0.1:7465` in Lootbag. Never expose the plain HTTP port publicly. For HTTPS, use a certificate trusted by both operating systems. Forward request headers and bodies unchanged. Allow 64 MiB catalog requests and 16 MiB block requests. Keep clocks synchronized.
3. Run `docker compose exec -T sync node server.mjs invite` in a private terminal. Paste the result directly into **Speicher & Geräte**. Each invitation expires in ten minutes and permits a single device to enroll. Do not share terminal output or store it in logs.
4. Check `docker compose exec -T sync node server.mjs devices`. Match the fingerprint against the device shown in the transfer panel. To remove an approved device use `docker compose exec -T sync node server.mjs revoke DEVICE_ID`. Revoke that device's S3 credentials independently if used.

All enrolled devices have read and write access. Every request is signed with a device key. The server verifies Ed25519 signatures, timestamps, body digests and nonces on writes. A catalog update needs the current ETag. Use a trusted operator. The server stores readable metadata and, without S3, readable asset blocks. There is no public management API. The CLI with access to the server volume is the administrator.

## Operations

- The named volume mounted at `/data` contains the SQLite catalog, approved public keys and any locally hosted blocks. Keep it private. Avoid logging request bodies, authorization headers and signed storage URLs.
- Stop the service with `docker compose stop` before taking a consistent volume backup. Back up the entire volume, including any SQLite side files. With S3, preserve the bucket as well. Periodically verify a restore on an isolated host.
- Update by backing up first, rebuilding the image and checking health. For rollback, stop the new container and restore the previous image and matching volume snapshot. `docker compose down` retains the named volume by default.
- Set storage quotas, monitor disk space and restrict access at the network boundary. A compromised enrolled device can publish changes or consume storage. Removing a device does not delete downloaded data.
- For a native Node deployment, set LOOTBAG_DATA to a dedicated private directory and run `node server.mjs`. The default listen address is 127.0.0.1. TLS_CERT and TLS_KEY can point to certificate and key files for direct HTTPS. The Compose-only LOOPBACK_PROXY switch is for a container whose port is only published to host loopback.
