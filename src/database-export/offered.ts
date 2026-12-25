// Exports a plugin that has no exporter of its own here: it offers files in
// process (docs/export-offers.md, "Any other plugin"), staged as they are.

import { mkdir, readdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import type { DatabaseExporter, ExportResult, TableExport } from './types.js'
import { errMsg } from '../errors.js'
import { atomicWrite, type ExportTransport } from './transport.js'

// For the plugin to start sending, which may include making its copy first (Tracks copies tracks.db then).
// Once data flows, only atomicWrite's limit on silence applies, so a large file on a slow disk is never cut.
const OPEN_TIMEOUT_MS = 3_600_000
const DETECT_TIMEOUT_MS = 5_000
const MANIFEST_TIMEOUT_MS = 10_000
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const PARTIAL_SUFFIX = '.partial'
// Free space a staged copy must leave, so a backup never fills the disk Signal K runs on.
const MIN_FREE_BYTES = 512 * 1024 * 1024
const MIN_FREE_SHARE = 0.05

export interface OfferedFilesExporterOptions {
  log?: (msg: string) => void
  /** Operator-visible: a file left out of the backup must not be debug-only. */
  warn?: (msg: string) => void
  /** Override how long a file may send nothing (tests). */
  idleMs?: number
  /** Override how long the plugin may take to start sending a file (tests). */
  openMs?: number
  /** Override statfs (tests). */
  statfs?: (path: string) => Promise<{ bavail: number; bsize: number; blocks: number }>
}

interface OfferedFile {
  name: string
  /** How large the plugin expects the file to be, if it knows. */
  bytes?: number
}

function safeName(name: string): boolean {
  return SAFE_NAME.test(name) && name !== '.' && name !== '..' && !name.endsWith(PARTIAL_SUFFIX)
}

export class OfferedFilesExporter implements DatabaseExporter {
  private readonly log: (msg: string) => void
  private readonly warn: (msg: string) => void
  private readonly statfs: NonNullable<OfferedFilesExporterOptions['statfs']>
  private readonly idleMs: number | undefined
  private readonly openMs: number

  constructor(
    readonly pluginId: string,
    private readonly transport: ExportTransport,
    opts: OfferedFilesExporterOptions = {}
  ) {
    this.log = (msg: string) => opts.log?.(`[offered-export ${pluginId}] ${msg}`)
    this.warn = (msg: string) => {
      const text = `[db-export] ${pluginId}: ${msg}`
      opts.log?.(text)
      opts.warn?.(text)
    }
    this.statfs = opts.statfs ?? statfs
    this.idleMs = opts.idleMs
    this.openMs = opts.openMs ?? OPEN_TIMEOUT_MS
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
    const files = await this.fetchFiles(MANIFEST_TIMEOUT_MS)
    await mkdir(stagingDir, { recursive: true })

    const exports: TableExport[] = []
    let totalBytes = 0
    for (const { name, bytes: expected } of files) {
      try {
        const room = await this.roomFor(stagingDir, expected ?? 0)
        const source = await this.openFile(name)
        // A size the plugin left out or understated must not eat the reserve either.
        const bytes = await atomicWrite(source, join(stagingDir, name), {
          maxBytes: room,
          ...(this.idleMs === undefined ? {} : { idleMs: this.idleMs })
        })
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
        this.warn(`${name} was not exported, its last copy, if any, stays: ${errMsg(err)}`)
      }
    }
    await this.removeUnlisted(stagingDir, new Set(files.map((f) => f.name)))

    return {
      pluginId: this.pluginId,
      tables: exports,
      totalBytes,
      durationMs: Date.now() - startedAt
    }
  }

  private async openFile(name: string): Promise<Readable> {
    const opening = new AbortController()
    const timer = setTimeout(() => {
      opening.abort(
        new Error(`the plugin did not start sending it within ${this.openMs / 60_000} min`)
      )
    }, this.openMs)
    try {
      return await this.transport.getStream(['files', name], { signal: opening.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  /** The bytes a file may take without eating into the reserve; throws when `expected` is more. */
  private async roomFor(stagingDir: string, expected: number): Promise<number> {
    const fs = await this.statfs(stagingDir)
    const free = fs.bavail * fs.bsize
    const reserve = Math.max(MIN_FREE_BYTES, fs.blocks * fs.bsize * MIN_FREE_SHARE)
    const room = free - reserve
    if (expected > room) {
      throw new Error(`not enough free disk space (${free} bytes free, ${expected} needed)`)
    }
    return Math.max(room, 0)
  }

  private async fetchFiles(timeoutMs: number): Promise<OfferedFile[]> {
    const body = (await this.transport.getJson(['files'], {
      signal: AbortSignal.timeout(timeoutMs)
    })) as { files?: unknown } | null
    if (!body || !Array.isArray(body.files)) {
      throw new Error(`manifest missing 'files' array`)
    }
    const files: OfferedFile[] = []
    for (const raw of body.files) {
      const { name, bytes } = (raw ?? {}) as { name?: unknown; bytes?: unknown }
      if (typeof name !== 'string') continue
      if (!safeName(name)) {
        this.log(`skip suspicious name: ${name}`)
        continue
      }
      files.push(
        typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0
          ? { name, bytes }
          : { name }
      )
    }
    return files
  }

  // A file the plugin no longer lists would otherwise stay in every snapshot.
  private async removeUnlisted(stagingDir: string, listed: ReadonlySet<string>): Promise<void> {
    for (const entry of await readdir(stagingDir)) {
      if (listed.has(entry)) continue
      await rm(join(stagingDir, entry), { recursive: true, force: true })
    }
  }
}
