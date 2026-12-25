/**
 * Database export orchestrator.
 *
 * Plugin-side counterpart to docs/v0.2-database-backup-design.md. Each
 * exporter reads the source plugin's export in process when the plugin
 * offers it (offers.ts), otherwise over its HTTP route on the SignalK
 * server itself — no container exec or shared filesystems involved.
 *
 * Supports QuestDB, Grafana and signalk-database, and any other plugin that
 * offers files in process. InfluxDB is intentionally out of scope
 * (see design doc).
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { GrafanaExporter } from './grafana.js'
import { QuestDBExporter } from './questdb.js'
import { OfferedFilesExporter } from './offered.js'
import { SignalKDatabaseExporter } from './signalk-database.js'
import type { DatabaseExporter, ExportResult } from './types.js'
import type { ExportTransport } from './transport.js'
import { errMsg } from '../errors.js'

const PLUGIN_ID = 'signalk-backup'
const STAGING_SUBDIR = 'database-exports'
// Exported by their own exporters; any other offering plugin gets OfferedFilesExporter.
const DEDICATED_EXPORTERS: ReadonlySet<string> = new Set([
  'signalk-questdb',
  'signalk-grafana',
  'signalk-database'
])

export interface ExportOrchestratorOptions {
  /** Host-visible path to the SignalK config root. */
  signalkConfigRoot: string
  /** SignalK server base URL (loopback) — used to talk to source plugins. */
  signalkBaseUrl: string
  /** Optional debug logger. */
  log?: (msg: string) => void
  // Operator-visible sink: an enabled export that produced nothing must not be
  // debug-only, which made a dead base URL look like "working fine" (#90).
  warn?: (msg: string) => void
  /** The in-process transport a plugin offers, if any; without one the exporter uses loopback HTTP. */
  transportFor?: (pluginId: string) => ExportTransport | undefined
  /** The plugins that offer an export in process. */
  offeringPlugins?: () => readonly string[]
  // Missing key = disabled, matching SCHEMA_DEFAULTS.databaseExport.
  enabled?: {
    questdb?: boolean
    grafana?: boolean
    signalkDatabase?: boolean
    otherPlugins?: boolean
  }
}

/**
 * Run every supported exporter whose `detect()` returns true. Each
 * exporter writes its parquet files under
 *   <configRoot>/plugin-config-data/signalk-backup/database-exports/<pluginId>/
 * which is the staging area kopia will pick up on the next snapshot.
 *
 * Errors in one exporter are logged but don't abort the rest — partial
 * coverage is preferable to none. The returned array contains one
 * ExportResult per exporter that ran (regardless of success).
 */
export async function runAllExports(opts: ExportOrchestratorOptions): Promise<ExportResult[]> {
  const stagingRoot = join(opts.signalkConfigRoot, 'plugin-config-data', PLUGIN_ID, STAGING_SUBDIR)
  await mkdir(stagingRoot, { recursive: true })

  const enabled = opts.enabled ?? {}
  // Whether each exporter reads in process, as chosen here, so its warning names the way it was asked.
  const exporters: { exporter: DatabaseExporter; inProcess: boolean }[] = []
  const add = (
    pluginId: string,
    make: (transport: ExportTransport | undefined) => DatabaseExporter
  ): void => {
    const transport = opts.transportFor?.(pluginId)
    exporters.push({ exporter: make(transport), inProcess: transport !== undefined })
  }
  if (enabled.questdb === true) {
    add(
      'signalk-questdb',
      (transport) =>
        new QuestDBExporter({ signalkBaseUrl: opts.signalkBaseUrl, transport, log: opts.log })
    )
  }
  if (enabled.grafana === true) {
    add(
      'signalk-grafana',
      (transport) =>
        new GrafanaExporter({ signalkBaseUrl: opts.signalkBaseUrl, transport, log: opts.log })
    )
  }
  if (enabled.signalkDatabase === true) {
    add(
      'signalk-database',
      (transport) =>
        new SignalKDatabaseExporter({
          signalkBaseUrl: opts.signalkBaseUrl,
          transport,
          log: opts.log
        })
    )
  }

  if (enabled.otherPlugins === true) {
    for (const pluginId of opts.offeringPlugins?.() ?? []) {
      const transport = opts.transportFor?.(pluginId)
      if (DEDICATED_EXPORTERS.has(pluginId) || !transport) continue
      exporters.push({
        exporter: new OfferedFilesExporter(pluginId, transport, { log: opts.log, warn: opts.warn }),
        inProcess: true
      })
    }
  }

  const results: ExportResult[] = []
  for (const { exporter, inProcess } of exporters) {
    // A throwing detect() must not strand the exporters queued behind it.
    let detected: boolean
    try {
      detected = await exporter.detect()
    } catch (err) {
      opts.warn?.(`[db-export] ${exporter.pluginId} detection failed: ${errMsg(err)}`)
      continue
    }
    if (!detected) {
      const warning = inProcess
        ? `${exporter.pluginId} export is enabled but the plugin did not answer — ` +
          `nothing was exported. Check that the plugin is enabled and running.`
        : `${exporter.pluginId} export is enabled but the plugin did not respond at ` +
          `${opts.signalkBaseUrl} — nothing was exported. Check that the plugin is ` +
          `installed and enabled, and that this is the URL SignalK actually listens on. ` +
          `With security on, update ${exporter.pluginId}: versions that do not offer ` +
          `their export in process can only be reached when read-only access is allowed.`
      opts.warn?.(`[db-export] ${warning}`)
      opts.log?.(`[db-export] skipping ${exporter.pluginId} (detect failed)`)
      continue
    }
    const stagingDir = join(stagingRoot, exporter.pluginId)
    try {
      const r = await exporter.exportAll(stagingDir)
      results.push(r)
      opts.log?.(
        `[db-export] ${exporter.pluginId}: ${r.tables.length} tables, ` +
          `${r.totalBytes} bytes, ${r.durationMs}ms`
      )
    } catch (err) {
      const msg = `[db-export] ${exporter.pluginId} failed: ${errMsg(err)}`
      opts.log?.(msg)
      // Nothing else reports an offered plugin's failure; its last export stays in place.
      if (exporter instanceof OfferedFilesExporter) opts.warn?.(msg)
    }
  }
  return results
}

export type { DatabaseExporter, ExportResult, TableExport } from './types.js'
export { GrafanaExporter } from './grafana.js'
export { OfferedFilesExporter } from './offered.js'
export { QuestDBExporter } from './questdb.js'
export { SignalKDatabaseExporter } from './signalk-database.js'
