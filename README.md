# signalk-backup

Scheduled deduplicated backups of your SignalK config (and optionally history) to local storage, USB / NAS, or Google Drive — with a tree-browser that lets you restore individual files from any snapshot, anywhere your user can write.

The plugin runs a React webapp inside the SignalK Admin UI and orchestrates a separate backup-engine container ([signalk-backup-server](https://github.com/dirkwa/signalk-backup-server)). All Kopia snapshot work happens in the container; the plugin handles the UI, the database-export tick, and host-side file writes for restores that target paths the container can't see.

## Features

- **Content-addressable deduplication** — Kopia stores file blobs once across all snapshots; identical config files between hourly/daily/weekly retention tiers cost nothing
- **Scheduled backups** — hourly / daily / weekly / on-startup tiers, each with independent retention
- **Cloud + local destinations** — Google Drive (rclone, `drive.file` scope, opt-in OAuth), USB / NAS via local-fs, or SMB share. Snapshots stay in the local Kopia repo even when cloud sync is configured
- **Restore from the second copy** — connect the same USB drive, SMB share or Google Drive on a new computer, and **Cloud sync** → **Restore from this destination** lists the servers that left a copy there and their backups. Reading from a copy does not change it. The sync mode and your own backup password belong to the computer, so set them again there
- **Selective restore** — browse any backup's file tree, download a single file or whole subdirectory, or restore in-place. The trailing slash on a custom path means "land inside as a directory", so `tmp/` plus a file source writes `tmp/<filename>` instead of overwriting `tmp` as a file
- **Restore-anywhere** — custom-path restores stream through the plugin and write under the SignalK user's permissions, so you can land restored bytes in `/tmp`, `/media/usb/...`, or your home directory — anywhere your user can write
- **Restore with safety backup** — every full restore creates a snapshot of the current state first; partial restores stash the existing target as a sibling before overwriting. Both flows can be rolled back automatically on failure. Restart Signal K after a full restore. Installed plugins (`node_modules/`) are not in the backup, so on a new computer install one of them from the App Store afterwards; npm then brings back all the others the restored `package.json` lists
- **Database export pipeline** — opt-in exporters for [signalk-questdb](https://github.com/dirkwa/signalk-questdb), [signalk-grafana](https://github.com/dirkwa/signalk-grafana), and [signalk-database](https://github.com/dirkwa/signalk-database), plus, on by default, any plugin that offers its data for backup, such as [Tracks](https://github.com/SignalK/tracks), periodically write consistent snapshots (parquet, SQLite checkpoint, provisioning YAML) to a staging dir that Kopia includes in every snapshot. Live DB files are excluded from filesystem backup to avoid torn-write hazards. The dedicated "Database exports" tab also extracts the export subtree from any historical backup without pulling the whole snapshot — a direct answer to "QuestDB shards bloat the full zip"
- **Respects metered links** — while [signalk-internet](https://github.com/meri-imperiumi/signalk-internet) is installed and enabled, automatic syncs to Google Drive wait while the boat's link is metered (e.g. Starlink on the high seas), behind a captive portal or offline, and catch up once it clears. A sync you start yourself always runs, and USB/NAS/SMB destinations are not affected. Without signalk-internet, syncs run as they always did. An external backup server needs a release with this support; an older one keeps syncing as before
- **Safe defaults** — a fresh install backs up locally on the backup server's default tiers and retention; nothing leaves the boat until you connect a cloud or network destination
- **Update detection** — checks ghcr.io for new container images via signalk-container's centralized update service
- **SignalK delta publishing** — each scheduled run emits `server.backup.*` metric paths and `notifications.server.backup.*` alarms on the SignalK delta stream, so KIP / Freeboard / dashboards see backup health natively (see [SignalK paths published](#signalk-paths-published) below)

## Requirements

- SignalK Server ≥ 2.24.0
- Node 22 or newer (24 recommended)
- [signalk-container](https://github.com/dirkwa/signalk-container) ≥ 1.6.0 (provides the container runtime)
- Podman or Docker on the host

## Install

```bash
# Via the SignalK Admin UI: Server → Appstore → "signalk-backup"
# (auto-enables on install — local backups start on the server's default schedule)
```

The plugin pulls `ghcr.io/dirkwa/signalk-backup-server` at a server version it pins itself (see [src/config/image-tag.ts](src/config/image-tag.ts)). Plugin releases and server releases are decoupled — you can pin or float either independently via the plugin's `imageTag` setting.

## How it works

```text
Browser
  └── /admin/#/e/signalk_backup                         ← plugin webapp (React, embedded in the admin UI)
       └── /plugins/signalk-backup/api/*                ← plugin's reverse proxy
            ├── /api/db-export/staging                  ← plugin-local (file lister)
            ├── /api/restore-partial-host               ← plugin-local (writes to host fs)
            └── /api/backups/*, /api/cloud/*, …         ← proxied to backup-server container
                 └── http://127.0.0.1:<port>/api/*
                      (Kopia snapshots, restore-with-rollback,
                       partial-restore state machine, cloud sync)
```

The plugin is most of the user experience:

- The **webapp** is a React panel bundled by Vite and embedded in the SignalK admin UI at `/admin/#/e/signalk_backup` (the bare `/signalk-backup/` URL redirects there). It shares the admin's React, runs in the admin origin and reads/writes via `fetch('/plugins/signalk-backup/api/*')`. No CORS dance, no separate auth — it inherits SignalK's.
- The **plugin process** owns three things directly: the database-export scheduler tick, an HTTP route that lists / streams files from the staging tree (so the webapp can show "live" exports), and an HTTP route that performs host-side file writes for custom-path restores.
- Everything else — Kopia snapshots, restore-with-rollback, cloud sync, scheduling — runs in the [signalk-backup-server](https://github.com/dirkwa/signalk-backup-server) container. The plugin reverse-proxies `/api/*` through to it, and adds a small set of explicit overrides above the catch-all proxy.

The webapp has four tabs:

- **Dashboard** — status, recent backups, scheduler next-run times
- **Backups** — create, list, download, restore (full or selective), upload a ZIP, delete
- **Database exports** — live staging table (one row per exporter file currently on disk) plus a "pick a backup → browse the database-exports subtree" extractor for grabbing historical shards without pulling the whole snapshot
- **Cloud sync** — provider chooser (Google Drive / local / SMB), credentials, sync mode, on-demand sync, restore from the copy

## Configuration

Most settings live in the **webapp** under Settings. The plugin's SignalK Admin UI config panel is intentionally small and handles only deployment-level options (the schema in [src/config/schema.ts](src/config/schema.ts) is the source of truth — update this list if you bump it):

- `managedContainer` — let the plugin manage the backup-server container (default), or point at an external instance
- `imageTag` — `auto` (default) runs a specific server version, so update notices name versions rather than "image rebuild available", and moves to newer releases (see `autoUpdateServer`). Pin a version to stay on it. `latest` follows the floating tag instead, which re-downloads the image (~400MB) on every update check.
- `autoUpdateServer` — with `auto`, install new server releases of the same major version without asking (default on). The plugin checks every 6 hours, downloads the image while the running server keeps working, switches once no restore is running, and goes back to the previous version if the new one does not start. A running cloud sync is interrupted and resumes on the next run. While [signalk-internet](https://github.com/meri-imperiumi/signalk-internet) is enabled and reports a metered, captive or offline link, the download waits and starts once the link clears; **Apply update** in the webapp's Settings always runs. Without signalk-internet, turn it off on a metered link.
- `externalUrl` — only used when `managedContainer: false`
- `emitSignalKDeltas` — publish backup health to the SignalK delta stream (default on; disable if you don't want these paths in your delta feed)
- `databaseExport.{questdb, grafana, signalkDatabase}` — enable per-exporter (default off; users opt in once their DB plugin is producing data)
- `databaseExport.otherPlugins` — export the plugins that offer their data for backup, such as Tracks (default on; a plugin offers its data only if its author chose to)
- `databaseExport.intervalMinutes` — how often the export tick runs (5–1440)

## Backup password

Your backups are always encrypted. Out of the box the engine uses a built-in default password, so backups work immediately with no setup. You can set your own password from the webapp under **Settings** at any time.

Changing the password **re-keys your existing repository in place** — your existing backups are preserved, not lost. The change is rolled back automatically if anything goes wrong, so the previous password keeps working and you can never be locked out of your own backups.

If you use **cloud sync** (Google Drive or SMB), the cloud copy shares the same password. After you change it, the plugin starts one sync to bring the cloud copy up to date — you don't need to re-upload everything. Until that sync finishes, don't restore from the cloud or delete your old cloud backups (they're your safety net if the sync is interrupted).

If you ever see a `found existing data in storage location` error, your backups are safe — the engine just couldn't open the repository (usually a password mismatch). See [Repository recovery](https://github.com/dirkwa/signalk-backup-server#repository-recovery) in the backup-server docs.

## SignalK paths published

When `emitSignalKDeltas` is on (default), the plugin publishes one delta per **scheduled** backup run (manual backups stay out of the delta stream by design). All paths sit under `vessels.<selfId>`:

| Path | Type | Units | Meaning |
|---|---|---|---|
| `server.backup.lastRunTimestamp` | RFC 3339 | — | When the last scheduled run started |
| `server.backup.lastStatus` | string | — | `success` or `failure` (failure if either local Kopia or cloud sync failed) |
| `server.backup.lastRunTier` | string | — | `hourly` / `daily` / `weekly` / `startup` |
| `server.backup.lastRunBytes` | number | `B` | Snapshot size on disk |
| `server.backup.nextScheduledTimestamp` | RFC 3339 | — | When the next scheduled run is due (earliest of all enabled tiers) |

Notification paths (alarm shape: `state` / `method` / `message` / `timestamp`):

| Path | State | Cleared when |
|---|---|---|
| `notifications.server.backup.failed` | `alert` (message names the failing destination) | next scheduled run succeeds |
| `notifications.server.backup.overdue` | `warn` (last success > 2× tier interval) | a scheduled run for that tier succeeds |
| `notifications.server.backup.storageLow` | `warn` < 10% free, `alert` < 5% | free space ≥ 12% (hysteresis) |
| `notifications.server.backup.cloudSyncOverdue` | `warn` (last successful cloud sync older than `cloudSyncOverdueDays`, 7 by default) | a cloud sync succeeds |

The cloud sync is checked every hour, and only while it runs after each backup or on a schedule; a manual sync never warns. A scheduled sync is given at least two of its intervals, so a weekly one warns after 14 days. Set `cloudSyncOverdueDays` to 0 to turn the warning off.

`meta` (units, displayName, description) is emitted once on the first event so the data browser renders column labels correctly. It also marks the `server.backup.*` paths never stale by default (`updateContract: "event"`, and `timeout: 0` for Signal K 2.31 to 2.37): each value stands until the next run, so with stale data detection on, Signal K does not time them out between runs. To have one time out anyway on Signal K 2.38 or later, give it the update contract `periodic` and a timeout in the Data Browser. To get human-readable byte values (`MB` / `GiB` / etc.) in the data browser, your SignalK server needs unit-preferences support for `B` — proposed upstream in [SignalK/signalk-server#2696](https://github.com/SignalK/signalk-server/pull/2696). Until that lands, the raw byte count is still emitted; clients can convert client-side.

## License

signalk-backup 1.0.0 and later is **source available, not open source**.
See [LICENSE.md](LICENSE.md).

**You may**, free of charge: run it on your own boat or fleet, private or
commercial; use it for internal company operations; modify it for your own use;
use it in education and research; and provide professional services around it.

**You may not**: redistribute it, or publish a modified version of it to npm or
anywhere else. Verbatim copies of official releases may be mirrored and cached.

Versions 0.10.1 and earlier remain available under the Apache-2.0 license, see
[LICENSE-Apache-2.0-through-v0.x.txt](LICENSE-Apache-2.0-through-v0.x.txt).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## See also

- [signalk-backup-server](https://github.com/dirkwa/signalk-backup-server) — the container image
- [signalk-container](https://github.com/dirkwa/signalk-container) — runtime substrate
- [Kopia](https://kopia.io/) — backup engine
- [rclone](https://rclone.org/) — cloud transport
