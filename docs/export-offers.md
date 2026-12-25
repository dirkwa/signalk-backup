# Offering a database export in process

A plugin whose data should not be copied as live files (a database it holds open) offers a consistent export to signalk-backup through the Signal K server's PropertyValues. signalk-backup calls it in the same Node process, so an export needs no HTTP request and works when security is on.

## The offer

Emit a `BackupExportOffer` ([src/database-export/offers.ts](../src/database-export/offers.ts), the authoritative definition) with `app.emitPropertyValue` under the name `signalk-backup:exporters`. Its `pluginId` is your plugin's own id; an offer naming another plugin is ignored.

`path` holds the segments that follow `/plugins/<id>/api/full-export/` in the plugin's HTTP routes, unencoded, and `query` its query parameters. Each function answers what that route answers: `getJson` its JSON body, `getStream` its body as a Node `Readable`. Reject with an `Error` where the route answers an error status.

- **Emit once per server process**, not on every `start()`. Signal K restarts a plugin on every configuration save, PropertyValues keep every value they are given, and the server caps them at 1000 in all. Keep a module-level flag, and let the functions find the running instance when they are called; while the plugin is stopped, they reject.
- **Stream, never buffer.** Return a `Readable` that produces the data as it is read, so a large table never sits in memory whole. Stop producing and release what the export holds (a query, a temporary file) when `signal` aborts or the stream is destroyed.
- **Read only.** The offer exports; nothing is written or restored through it.

Any plugin in the process can read the offer and call it. That gives it nothing new: plugins run with the server's own rights and could read the files themselves. PropertyValues are not reachable over HTTP or WebSocket.

## Paths signalk-backup reads

| Plugin | `getJson` | `getStream` |
| --- | --- | --- |
| signalk-questdb | `['tables']` → `{ tables: string[], ranges?: { [table]: [from, to][] } }` | `[table]` with `from`, `to` (ISO instants, half-open) → Parquet |
| signalk-grafana | `['dashboards']` → `{ dashboards }`, `['provisioning']` → `{ files }` | `['db']`, `['dashboards', name]`, `['provisioning', relPath]` |
| signalk-database | `['databases']` → `{ databases }` | `[id]` → SQLite |

`ranges` names, for each table, the times of the first and last row of each partition (ISO instants). signalk-backup exports the last weeks on every run and, with `ranges`, all older weeks that have rows, newest first and spread over several runs. Without it, history from before the first export is left out.

## Any other plugin

A plugin with no exporter of its own in signalk-backup offers files, staged as they are under `database-exports/<pluginId>/` while **Export other plugins that offer their data for backup** is on:

- `getJson(['files'])` → `{ files: [{ name: string, bytes?: number }] }`. Names are single path segments of letters, digits, `.`, `_` and `-`; `.`, `..` and names ending in `.partial` are reserved, and a file named so is skipped. `bytes` is the size you expect the file to have; a file that would leave too little free disk space is not staged, and one that grows past the room it has is stopped, whatever `bytes` said.
- `getStream(['files', name])` → the file.

A file is replaced only once its new copy has been read whole, and a file no longer listed is removed. A file that fails, or would leave too little free disk space, keeps its last copy and gives a warning; the rest of the backup goes on. Reject `getJson` while the data cannot be exported (the plugin is stopped, say): signalk-backup then keeps the files it has and gives a warning. SignalK/tracks offers `tracks.db` this way.

## Versions

signalk-backup reads QuestDB, Grafana and signalk-database in process when they have offered an export, and over their HTTP routes otherwise, so either side can be updated first. Any other plugin is exported only through its offer: without one, nothing of it is exported. Over HTTP an export only works while security is off or read-only access is allowed.
