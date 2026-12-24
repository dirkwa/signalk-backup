# Offering a database export in process

A plugin whose data should not be copied as live files (a database it holds open) offers a consistent export to signalk-backup through the Signal K server's PropertyValues. signalk-backup calls it in the same Node process, so an export needs no HTTP request and works when security is on.

## The offer

Emit it with `app.emitPropertyValue` under the name `signalk-backup:exporters`:

```ts
interface BackupExportOffer {
  apiVersion: 1
  // Your plugin id. An offer whose pluginId is not the id of the plugin emitting it is ignored.
  pluginId: string
  getJson(path: readonly string[], opts: { signal: AbortSignal }): Promise<unknown>
  getStream(
    path: readonly string[],
    opts: { signal: AbortSignal; query?: Readonly<Record<string, string>> }
  ): Promise<Readable>
}
```

`path` holds the segments that follow `/plugins/<id>/api/full-export/` in the plugin's HTTP routes, unencoded, and `query` its query parameters. Each function answers what that route answers: `getJson` its JSON body, `getStream` its body as a Node `Readable`. Reject with an `Error` where the route answers an error status.

- **Emit once per server process**, not on every `start()`. Signal K restarts a plugin on every configuration save, PropertyValues keep every value they are given, and the server caps them at 1000 in all. Keep a module-level flag, and let the functions find the running instance when they are called; while the plugin is stopped, they reject.
- **Stream, never buffer.** Return a `Readable` that produces the data as it is read, so a large table never sits in memory whole. Stop producing and release what the export holds (a query, a temporary file) when `signal` aborts or the stream is destroyed.
- **Read only.** The offer exports; nothing is written or restored through it.

Any plugin in the process can read the offer and call it. That gives it nothing new: plugins run with the server's own rights and could read the files themselves. PropertyValues are not reachable over HTTP or WebSocket.

## Paths signalk-backup reads

| Plugin | `getJson` | `getStream` |
| --- | --- | --- |
| signalk-questdb | `['tables']` → `{ tables: string[] }` | `[table]` with `from`, `to` (ISO instants, half-open) → Parquet |
| signalk-grafana | `['dashboards']` → `{ dashboards }`, `['provisioning']` → `{ files }` | `['db']`, `['dashboards', name]`, `['provisioning', relPath]` |
| signalk-database | `['databases']` → `{ databases }` | `[id]` → SQLite |

## Versions

signalk-backup reads a plugin in process when the plugin has offered an export, and over its HTTP route otherwise, so either side can be updated first. Over HTTP an export only works while security is off or read-only access is allowed.
