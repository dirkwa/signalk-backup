/**
 * QuestDB exporter — pulls data from signalk-questdb's full-export data:
 *   tables → { tables: [...], ranges?: { <table>: [[first, last], ...] } }
 *   <table>?from=&to= → parquet stream
 *
 * reached through an ExportTransport (see transport.ts).
 *
 * For each table we partition the export by ISO week into one parquet
 * file per week. Closed weeks become byte-identical across export cycles
 * and dedup perfectly in kopia. The current ("open") week plus a small
 * rolling churn window get re-exported each cycle to absorb late arrivals.
 * Older weeks with rows (ranges) follow newest first, a few per cycle.
 *
 * Streams the response body directly to a temp file in the shard's
 * directory, then atomically renames into place — so a snapshot
 * mid-export never sees a half-written parquet.
 */

import { mkdir, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseExporter, ExportResult, TableExport } from './types.js'
import { errMsg } from '../errors.js'
import { atomicWrite, httpTransport, type ExportTransport } from './transport.js'
import {
  weekStartUtc,
  weekEndUtc,
  isoWeekOf,
  formatIsoWeek,
  weeksBetween,
  compareIsoWeek,
  type IsoWeek
} from './iso-week.js'
import {
  readManifest,
  writeManifest,
  MANIFEST_SCHEMA_VERSION,
  type Manifest,
  type ShardEntry
} from './manifest.js'

const QUESTDB_PLUGIN_ID = 'signalk-questdb'
const DEFAULT_SIGNALK_BASE = 'http://127.0.0.1:3000'
const FETCH_TIMEOUT_MS = 600_000
const LIST_TIMEOUT_MS = 10_000
const SAFE_TABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/** Closed weeks within this many cycles still get re-exported (late-arrival absorption). */
const ROLLING_CHURN_WEEKS = 4
/** Time per table and run for weeks before that. */
const BACKFILL_BUDGET_MS = 30_000

export interface QuestDBExporterOptions {
  signalkBaseUrl?: string
  log?: (msg: string) => void
  /** Override fetch (tests). */
  fetch?: typeof fetch
  transport?: ExportTransport
  /** Override "now" (tests). */
  now?: () => Date
  backfillBudgetMs?: number
}

type TimeRange = [from: string, to: string]

function isTimeRange(v: unknown): v is TimeRange {
  return (
    Array.isArray(v) &&
    v.length === 2 &&
    v.every((t) => typeof t === 'string' && !Number.isNaN(Date.parse(t)))
  )
}

function weeksWithRows(ranges: readonly TimeRange[]): IsoWeek[] {
  const weeks = new Map<string, IsoWeek>()
  for (const [from, to] of ranges) {
    for (const week of weeksBetween(isoWeekOf(new Date(from)), isoWeekOf(new Date(to)))) {
      weeks.set(formatIsoWeek(week), week)
    }
  }
  return [...weeks.values()]
}

export class QuestDBExporter implements DatabaseExporter {
  readonly pluginId = QUESTDB_PLUGIN_ID

  private readonly transport: ExportTransport
  private readonly nowImpl: () => Date
  private readonly backfillBudgetMs: number

  constructor(opts: QuestDBExporterOptions = {}) {
    this.transport =
      opts.transport ??
      httpTransport(opts.signalkBaseUrl ?? DEFAULT_SIGNALK_BASE, this.pluginId, opts.fetch ?? fetch)
    this.nowImpl = opts.now ?? (() => new Date())
    this.backfillBudgetMs = opts.backfillBudgetMs ?? BACKFILL_BUDGET_MS
    this.log = (msg: string) => opts.log?.(`[questdb-export] ${msg}`)
  }

  private readonly log: (msg: string) => void

  async detect(): Promise<boolean> {
    try {
      const { tables } = await this.listTables()
      return tables.length > 0
    } catch (err) {
      this.log(`detect failed: ${errMsg(err)}`)
      return false
    }
  }

  async exportAll(stagingDir: string): Promise<ExportResult> {
    const startedAt = Date.now()
    await mkdir(stagingDir, { recursive: true })
    const { tables, ranges } = await this.listTables()

    const exports: TableExport[] = []
    for (const table of tables) {
      if (!SAFE_TABLE_NAME.test(table)) {
        this.log(`refusing unsafe table identifier: ${table}`)
        continue
      }
      try {
        exports.push(await this.exportTable(table, stagingDir, ranges.get(table)))
      } catch (err) {
        this.log(`export failed for ${table}: ${errMsg(err)}`)
      }
    }

    return {
      pluginId: this.pluginId,
      tables: exports,
      totalBytes: exports.reduce((acc, t) => acc + t.bytes, 0),
      durationMs: Date.now() - startedAt
    }
  }

  // ---------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------

  private async listTables(): Promise<{ tables: string[]; ranges: Map<string, TimeRange[]> }> {
    const body = (await this.transport.getJson(['tables'], {
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS)
    })) as { tables?: unknown; ranges?: unknown } | null
    if (!body || !Array.isArray(body.tables)) {
      throw new Error(`tables response missing 'tables' array`)
    }
    const out: string[] = []
    for (const t of body.tables) {
      if (typeof t === 'string') out.push(t)
    }
    const ranges = new Map<string, TimeRange[]>()
    if (typeof body.ranges === 'object' && body.ranges !== null) {
      for (const [table, list] of Object.entries(body.ranges)) {
        if (Array.isArray(list)) ranges.set(table, list.filter(isTimeRange))
      }
    }
    return { tables: out, ranges }
  }

  private async exportTable(
    table: string,
    stagingDir: string,
    ranges: readonly TimeRange[] | undefined
  ): Promise<TableExport> {
    const tableDir = join(stagingDir, table)
    await mkdir(tableDir, { recursive: true })

    // One-shot migration of any pre-partitioning flat file. Move-aside,
    // never delete — user may want to re-import it.
    await this.migrateLegacyFlatFile(stagingDir, table)

    const existing = await readManifest(tableDir)
    const nowIso = this.nowImpl()
    const currentWeek = isoWeekOf(nowIso)

    const churnCutoff = this.churnCutoffWeek(currentWeek)
    const fileOf = (week: IsoWeek): string => `${table}_${formatIsoWeek(week)}.parquet`

    // Closed weeks already exported stay as they are, also once QuestDB's retention has dropped their rows.
    const shards = new Map<string, ShardEntry>()
    for (const shard of existing?.shards ?? []) {
      const closed = compareIsoWeek(isoWeekOf(new Date(shard.weekStart)), churnCutoff) < 0
      if (closed && existsSync(join(tableDir, shard.file))) shards.set(shard.file, shard)
    }
    const shardsSkipped = shards.size
    let shardsWritten = 0
    let bytesWritten = 0
    const exportWeek = async (week: IsoWeek): Promise<void> => {
      const file = fileOf(week)
      const { bytes } = await this.exportWeekToShard(table, week, tableDir, file)
      shards.set(file, {
        file,
        weekStart: weekStartUtc(week).toISOString(),
        bytes,
        exportedAt: nowIso.toISOString()
      })
      shardsWritten++
      bytesWritten += bytes
    }

    for (const week of weeksBetween(churnCutoff, currentWeek)) await exportWeek(week)

    const failedBefore = Array.isArray(existing?.failedShards) ? existing.failedShards : []
    const failed = new Set(failedBefore)
    const older = (
      ranges ? weeksWithRows(ranges) : this.weeksSinceFirstShard(existing, churnCutoff)
    )
      .filter((week) => compareIsoWeek(week, churnCutoff) < 0 && !shards.has(fileOf(week)))
      .sort(
        (a, b) =>
          failedBefore.indexOf(fileOf(a)) - failedBefore.indexOf(fileOf(b)) || compareIsoWeek(b, a)
      )
    // A backup waits for this run, so years of history are spread over several: at least one week each time.
    // Without ranges the manifest's first shard is all that says how far back to go, so no week may be put off or passed over.
    const deadline = ranges ? Date.now() + this.backfillBudgetMs : Infinity
    let olderLeft = older.length
    for (const week of older) {
      try {
        await exportWeek(week)
        failed.delete(fileOf(week))
        olderLeft--
      } catch (err) {
        if (!ranges) throw err
        failed.delete(fileOf(week))
        failed.add(fileOf(week))
        this.log(`${table}: older week ${formatIsoWeek(week)} failed: ${errMsg(err)}`)
      }
      if (Date.now() >= deadline) break
    }
    if (olderLeft > 0) this.log(`${table}: ${olderLeft} older weeks left for the next runs`)

    const newShards = [...shards.values()].sort((a, b) => a.weekStart.localeCompare(b.weekStart))

    const openFile = fileOf(currentWeek)
    const manifest: Manifest = {
      tableName: table,
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      shards: newShards,
      openShard: openFile,
      ...(failed.size > 0 ? { failedShards: [...failed] } : {}),
      lastExportRun: nowIso.toISOString()
    }
    await writeManifest(tableDir, manifest)

    this.log(
      `${table}: ${shardsWritten} shards written, ${shardsSkipped} unchanged, ${bytesWritten} bytes`
    )

    return {
      table,
      tableDir,
      shardsWritten,
      shardsSkipped,
      bytes: bytesWritten
    }
  }

  /**
   * If the staging dir has a `<table>.parquet` directly (pre-partitioning
   * layout), move it aside to `<table>.parquet.legacy`. Idempotent.
   */
  private async migrateLegacyFlatFile(stagingDir: string, table: string): Promise<void> {
    const flat = join(stagingDir, `${table}.parquet`)
    const legacy = `${flat}.legacy`
    if (existsSync(flat) && !existsSync(legacy)) {
      try {
        await rename(flat, legacy)
        this.log(
          `migrated legacy ${table}.parquet → ${table}.parquet.legacy; partitioned export starting fresh`
        )
      } catch (err) {
        // Non-fatal: leave the flat file in place. Next cycle retries.
        this.log(`legacy-file migration failed for ${table}: ${errMsg(err)}`)
      }
    }
  }

  // Without ranges from the source plugin the first shard is the only hint at how far back rows go.
  private weeksSinceFirstShard(manifest: Manifest | null, until: IsoWeek): IsoWeek[] {
    const first = manifest?.shards.map((s) => s.weekStart).sort()[0]
    return first === undefined ? [] : weeksBetween(isoWeekOf(new Date(first)), until)
  }

  private churnCutoffWeek(current: IsoWeek): IsoWeek {
    // Walk back ROLLING_CHURN_WEEKS Mondays from the current week's Monday.
    const start = weekStartUtc(current)
    const earlier = new Date(start.getTime() - ROLLING_CHURN_WEEKS * 7 * 86_400_000)
    return isoWeekOf(earlier)
  }

  private async exportWeekToShard(
    table: string,
    week: IsoWeek,
    tableDir: string,
    filename: string
  ): Promise<{ bytes: number }> {
    const source = await this.transport.getStream([table], {
      query: {
        from: weekStartUtc(week).toISOString(),
        to: weekEndUtc(week).toISOString()
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    const bytes = await atomicWrite(source, join(tableDir, filename))
    return { bytes }
  }
}
