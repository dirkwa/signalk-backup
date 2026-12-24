// Mirrors the Grafana exporter: pulls signalk-database's full-export {databases,<id>} through an ExportTransport and stages one db.sqlite per consumer-plugin into kopia's snapshot tree.

import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseExporter, ExportResult, TableExport } from './types.js'
import { errMsg } from '../errors.js'
import { atomicWrite, httpTransport, type ExportTransport } from './transport.js'

const SIGNALK_DATABASE_PLUGIN_ID = 'signalk-database'
const DEFAULT_SIGNALK_BASE = 'http://127.0.0.1:3000'
const FETCH_TIMEOUT_MS = 600_000
const DETECT_TIMEOUT_MS = 5_000
const MANIFEST_TIMEOUT_MS = 10_000
// Same id grammar the source plugin enforces — reject early so we never
// even try a fetch the server would 400 on.
const SAFE_ID = /^[A-Za-z0-9._-]+$/

export interface SignalKDatabaseExporterOptions {
  signalkBaseUrl?: string
  log?: (msg: string) => void
  /** Override fetch (tests). */
  fetch?: typeof fetch
  /** Reach the plugin some other way than loopback HTTP. */
  transport?: ExportTransport
}

interface DatabaseEntry {
  id: string
  bytes: number
  modifiedAt: string
}

export class SignalKDatabaseExporter implements DatabaseExporter {
  readonly pluginId = SIGNALK_DATABASE_PLUGIN_ID

  private readonly transport: ExportTransport
  private readonly log: (msg: string) => void

  constructor(opts: SignalKDatabaseExporterOptions = {}) {
    this.transport =
      opts.transport ??
      httpTransport(opts.signalkBaseUrl ?? DEFAULT_SIGNALK_BASE, this.pluginId, opts.fetch ?? fetch)
    this.log = (msg: string) => opts.log?.(`[signalk-database-export] ${msg}`)
  }

  async detect(): Promise<boolean> {
    // Manifest is cheap — GET returning 200 with a `databases` array even
    // when there are zero consumer DBs yet (empty plugin-config-data).
    try {
      const manifest = await this.fetchManifest(DETECT_TIMEOUT_MS)
      return Array.isArray(manifest)
    } catch (err) {
      this.log(`detect failed: ${errMsg(err)}`)
      return false
    }
  }

  async exportAll(stagingDir: string): Promise<ExportResult> {
    const startedAt = Date.now()
    await mkdir(stagingDir, { recursive: true })

    // Reset the staging tree so DBs removed from disk (because the
    // consumer plugin was uninstalled) don't linger in kopia forever.
    await this.resetStagingDir(stagingDir)
    await mkdir(stagingDir, { recursive: true })

    const manifest = await this.fetchManifest(MANIFEST_TIMEOUT_MS)

    const exports: TableExport[] = []
    let totalBytes = 0

    for (const entry of manifest) {
      if (!SAFE_ID.test(entry.id) || entry.id === '.' || entry.id === '..') {
        this.log(`skip suspicious id: ${entry.id}`)
        continue
      }
      try {
        const bytes = await this.exportOne(entry, stagingDir)
        exports.push({
          // `table` is the per-row label in the result manifest. For us,
          // each row is a whole consumer DB — use the id verbatim.
          table: entry.id,
          tableDir: join(stagingDir, entry.id),
          shardsWritten: 1,
          shardsSkipped: 0,
          bytes
        })
        totalBytes += bytes
      } catch (err) {
        this.log(`export ${entry.id} failed: ${errMsg(err)}`)
      }
    }

    return {
      pluginId: this.pluginId,
      tables: exports,
      totalBytes,
      durationMs: Date.now() - startedAt
    }
  }

  // -------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------

  private async fetchManifest(timeoutMs: number): Promise<DatabaseEntry[]> {
    const body = (await this.transport.getJson(['databases'], {
      signal: AbortSignal.timeout(timeoutMs)
    })) as { databases?: unknown } | null
    if (!body || !Array.isArray(body.databases)) {
      throw new Error(`manifest missing 'databases' array`)
    }
    const out: DatabaseEntry[] = []
    for (const raw of body.databases) {
      const parsed = this.parseEntry(raw)
      if (parsed) out.push(parsed)
    }
    return out
  }

  private parseEntry(raw: unknown): DatabaseEntry | null {
    if (!raw || typeof raw !== 'object') return null
    const o = raw as Record<string, unknown>
    if (typeof o.id !== 'string' || typeof o.bytes !== 'number') return null
    if (typeof o.modifiedAt !== 'string') return null
    return { id: o.id, bytes: o.bytes, modifiedAt: o.modifiedAt }
  }

  private async exportOne(entry: DatabaseEntry, stagingDir: string): Promise<number> {
    const dir = join(stagingDir, entry.id)
    await mkdir(dir, { recursive: true })
    const finalPath = join(dir, 'db.sqlite')

    const source = await this.transport.getStream([entry.id], {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    const bytes = await atomicWrite(source, finalPath)
    this.log(`wrote ${entry.id}/db.sqlite (${bytes} bytes)`)
    return bytes
  }

  // Errors propagate so a failed reset reports as failed-section instead of emitting a half-fresh half-stale tree.
  private async resetStagingDir(root: string): Promise<void> {
    await rm(root, { recursive: true, force: true })
  }
}
