// Exports a plugin that has no exporter of its own here: it offers files in
// process (docs/export-offers.md, "Any other plugin"), staged as they are.

import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseExporter, ExportResult, TableExport } from './types.js'
import { errMsg } from '../errors.js'
import { atomicWrite, type ExportTransport } from './transport.js'

const FETCH_TIMEOUT_MS = 600_000
const DETECT_TIMEOUT_MS = 5_000
const MANIFEST_TIMEOUT_MS = 10_000
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const PARTIAL_SUFFIX = '.partial'

function safeName(name: string): boolean {
  return SAFE_NAME.test(name) && name !== '.' && name !== '..' && !name.endsWith(PARTIAL_SUFFIX)
}

export class OfferedFilesExporter implements DatabaseExporter {
  private readonly log: (msg: string) => void

  constructor(
    readonly pluginId: string,
    private readonly transport: ExportTransport,
    log?: (msg: string) => void
  ) {
    this.log = (msg: string) => log?.(`[offered-export ${pluginId}] ${msg}`)
  }

  async detect(): Promise<boolean> {
    try {
      await this.fetchFiles(DETECT_TIMEOUT_MS)
      return true
    } catch (err) {
      this.log(`detect failed: ${errMsg(err)}`)
      return false
    }
  }

  async exportAll(stagingDir: string): Promise<ExportResult> {
    const startedAt = Date.now()
    // Listed before the staging dir is touched, so a plugin that cannot answer leaves its last export in place.
    const names = await this.fetchFiles(MANIFEST_TIMEOUT_MS)
    await mkdir(stagingDir, { recursive: true })

    const exports: TableExport[] = []
    let totalBytes = 0
    for (const name of names) {
      try {
        const source = await this.transport.getStream(['files', name], {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        })
        const bytes = await atomicWrite(source, join(stagingDir, name))
        this.log(`wrote ${name} (${bytes} bytes)`)
        exports.push({
          table: name,
          tableDir: stagingDir,
          shardsWritten: 1,
          shardsSkipped: 0,
          bytes
        })
        totalBytes += bytes
      } catch (err) {
        this.log(`export ${name} failed: ${errMsg(err)}`)
      }
    }
    await this.removeUnlisted(stagingDir, new Set(names))

    return {
      pluginId: this.pluginId,
      tables: exports,
      totalBytes,
      durationMs: Date.now() - startedAt
    }
  }

  private async fetchFiles(timeoutMs: number): Promise<string[]> {
    const body = (await this.transport.getJson(['files'], {
      signal: AbortSignal.timeout(timeoutMs)
    })) as { files?: unknown } | null
    if (!body || !Array.isArray(body.files)) {
      throw new Error(`manifest missing 'files' array`)
    }
    const names: string[] = []
    for (const raw of body.files) {
      const name = (raw as { name?: unknown } | null)?.name
      if (typeof name !== 'string') continue
      if (!safeName(name)) {
        this.log(`skip suspicious name: ${name}`)
        continue
      }
      names.push(name)
    }
    return names
  }

  // A file the plugin no longer lists would otherwise stay in every snapshot.
  private async removeUnlisted(stagingDir: string, listed: ReadonlySet<string>): Promise<void> {
    for (const entry of await readdir(stagingDir)) {
      if (listed.has(entry)) continue
      await rm(join(stagingDir, entry), { recursive: true, force: true })
    }
  }
}
