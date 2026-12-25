import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { PropertyValues } from '@signalk/server-api'
import { EXPORT_OFFERS_PROPERTY, ExportOffers } from '../src/database-export/offers.js'
import { OfferedFilesExporter, runAllExports } from '../src/database-export/index.js'
import type { ExportTransport } from '../src/database-export/transport.js'

function filesOffer(files: Record<string, string>, pluginId = 'tracks') {
  const requested: string[][] = []
  const transport: ExportTransport = {
    getJson: (path) =>
      Promise.resolve(
        path.join('/') === 'files' ? { files: Object.keys(files).map((name) => ({ name })) } : null
      ),
    getStream: (path) => {
      requested.push([...path])
      const content = files[path[1] ?? '']
      return content === undefined
        ? Promise.reject(new Error('unknown export path'))
        : Promise.resolve(Readable.from([Buffer.from(content)]))
    }
  }
  return { apiVersion: 1, pluginId, ...transport, requested }
}

const GIB = 1024 ** 3
const disk = (freeBytes: number, totalBytes = 64 * GIB) => ({
  statfs: () =>
    Promise.resolve({ bavail: freeBytes / 4096, bsize: 4096, blocks: totalBytes / 4096 })
})
const roomy = disk(32 * GIB)

describe('OfferedFilesExporter', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sk-backup-offered-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('stages every file the plugin lists', async () => {
    const offer = filesOffer({ 'tracks.db': 'db-bytes', 'notes.json': '{}' })
    const result = await new OfferedFilesExporter('tracks', offer, roomy).exportAll(dir)

    expect(result.tables.map((t) => t.table)).toEqual(['tracks.db', 'notes.json'])
    expect(result.totalBytes).toBe(10)
    expect(await readFile(join(dir, 'tracks.db'), 'utf8')).toBe('db-bytes')
    expect(offer.requested).toEqual([
      ['files', 'tracks.db'],
      ['files', 'notes.json']
    ])
  })

  it('skips names that would leave the staging dir', async () => {
    const offer = filesOffer({ '../settings.json': 'x', '..': 'x', 'a.partial': 'x', 'ok.db': 'y' })
    const result = await new OfferedFilesExporter('tracks', offer, roomy).exportAll(dir)

    expect(result.tables.map((t) => t.table)).toEqual(['ok.db'])
    expect(await readdir(dir)).toEqual(['ok.db'])
  })

  it('removes files the plugin no longer lists', async () => {
    await writeFile(join(dir, 'old.db'), 'stale')
    await mkdir(join(dir, 'old-dir'))
    await new OfferedFilesExporter('tracks', filesOffer({ 'tracks.db': 'new' }), roomy).exportAll(
      dir
    )

    expect(await readdir(dir)).toEqual(['tracks.db'])
  })

  it('keeps the last export when the plugin cannot list its files', async () => {
    await writeFile(join(dir, 'tracks.db'), 'last good')
    const transport: ExportTransport = {
      getJson: () => Promise.reject(new Error('tracks are not being recorded')),
      getStream: () => Promise.reject(new Error('unreachable'))
    }
    const exporter = new OfferedFilesExporter('tracks', transport, roomy)

    expect(await exporter.detect()).toBe(false)
    await expect(exporter.exportAll(dir)).rejects.toThrow('not being recorded')
    expect(await readFile(join(dir, 'tracks.db'), 'utf8')).toBe('last good')
  })

  it('keeps the last copy of a file whose export fails', async () => {
    await writeFile(join(dir, 'tracks.db'), 'last good')
    const offer = filesOffer({ 'tracks.db': 'new' })
    const failing: ExportTransport = {
      getJson: (path, opts) => offer.getJson(path, opts),
      getStream: () => Promise.resolve(Readable.from(errorAfterFirstChunk()))
    }
    const result = await new OfferedFilesExporter('tracks', failing, roomy).exportAll(dir)

    expect(result.tables).toEqual([])
    expect(await readdir(dir)).toEqual(['tracks.db'])
    expect(await readFile(join(dir, 'tracks.db'), 'utf8')).toBe('last good')
  })
})

describe('OfferedFilesExporter on a nearly full disk', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sk-backup-offered-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const sized = (bytes: number): ExportTransport => ({
    getJson: () => Promise.resolve({ files: [{ name: 'tracks.db', bytes }] }),
    getStream: () => Promise.resolve(Readable.from([Buffer.from('new')]))
  })

  it('keeps the last copy and warns when the file would leave too little space', async () => {
    await writeFile(join(dir, 'tracks.db'), 'last good')
    const warnings: string[] = []
    const exporter = new OfferedFilesExporter('tracks', sized(2 * GIB), {
      ...disk(3 * GIB),
      warn: (m) => warnings.push(m)
    })
    const result = await exporter.exportAll(dir)

    expect(result.tables).toEqual([])
    expect(await readFile(join(dir, 'tracks.db'), 'utf8')).toBe('last good')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('not enough free disk space')
  })

  const MIB = 1024 * 1024
  const streaming = (bytes?: number): ExportTransport => ({
    getJson: () =>
      Promise.resolve({
        files: [bytes === undefined ? { name: 'tracks.db' } : { name: 'tracks.db', bytes }]
      }),
    getStream: () => Promise.resolve(Readable.from([Buffer.alloc(60), Buffer.alloc(60)]))
  })

  it.each([
    ['leaves its size out', undefined],
    ['understates its size', 5]
  ])('stops a file that %s once it would eat into the reserve', async (_case, bytes) => {
    await writeFile(join(dir, 'tracks.db'), 'last good')
    const warnings: string[] = []
    const exporter = new OfferedFilesExporter('tracks', streaming(bytes), {
      ...disk(512 * MIB + 100, GIB),
      warn: (m) => warnings.push(m)
    })
    const result = await exporter.exportAll(dir)

    expect(result.tables).toEqual([])
    expect(await readFile(join(dir, 'tracks.db'), 'utf8')).toBe('last good')
    expect(await readdir(dir)).toEqual(['tracks.db'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('larger than the 100 bytes there is room for')
  })

  it('keeps the last copy and warns when a plugin stops sending mid-copy', async () => {
    await writeFile(join(dir, 'tracks.db'), 'last good')
    const stalled = new Readable({ read() {} })
    stalled.push('part')
    const warnings: string[] = []
    const exporter = new OfferedFilesExporter(
      'tracks',
      {
        getJson: () => Promise.resolve({ files: [{ name: 'tracks.db' }] }),
        getStream: () => Promise.resolve(stalled)
      },
      { ...roomy, idleMs: 50, warn: (m) => warnings.push(m) }
    )
    const result = await exporter.exportAll(dir)

    expect(result.tables).toEqual([])
    expect(await readFile(join(dir, 'tracks.db'), 'utf8')).toBe('last good')
    expect(await readdir(dir)).toEqual(['tracks.db'])
    expect(warnings[0]).toContain('no data for 0.05 s')
  })

  it('lets a copy run past the time it had to start, while data keeps coming', async () => {
    let signal: AbortSignal | undefined
    const exporter = new OfferedFilesExporter(
      'tracks',
      {
        getJson: () => Promise.resolve({ files: [{ name: 'tracks.db' }] }),
        getStream: (_path, opts) => {
          signal = opts.signal
          return Promise.resolve(
            Readable.from(
              (async function* () {
                for (let i = 0; i < 5; i++) {
                  await new Promise((resolve) => setTimeout(resolve, 30))
                  yield Buffer.from('x')
                }
              })()
            )
          )
        }
      },
      { ...roomy, openMs: 50 }
    )
    const result = await exporter.exportAll(dir)

    expect(result.tables.map((t) => t.bytes)).toEqual([5])
    expect(signal?.aborted).toBe(false)
  })

  it('gives up on a plugin that never starts sending, keeping the last copy', async () => {
    await writeFile(join(dir, 'tracks.db'), 'last good')
    const warnings: string[] = []
    const exporter = new OfferedFilesExporter(
      'tracks',
      {
        getJson: () => Promise.resolve({ files: [{ name: 'tracks.db' }] }),
        getStream: (_path, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(signal.reason as Error)
            })
          })
      },
      { ...roomy, openMs: 50, warn: (m) => warnings.push(m) }
    )
    const result = await exporter.exportAll(dir)

    expect(result.tables).toEqual([])
    expect(await readFile(join(dir, 'tracks.db'), 'utf8')).toBe('last good')
    expect(warnings[0]).toContain('did not start sending it')
  })

  it('stages the file when enough space is left', async () => {
    const exporter = new OfferedFilesExporter('tracks', sized(1 * GIB), disk(8 * GIB))
    const result = await exporter.exportAll(dir)

    expect(result.tables.map((t) => t.table)).toEqual(['tracks.db'])
  })
})

// eslint-disable-next-line @typescript-eslint/require-await
async function* errorAfterFirstChunk(): AsyncGenerator<Buffer> {
  yield Buffer.from('part')
  throw new Error('copy failed')
}

describe('runAllExports for other plugins', () => {
  let dir: string
  let propertyValues: PropertyValues
  let offers: ExportOffers
  const staged = (...parts: string[]) =>
    join(dir, 'plugin-config-data', 'signalk-backup', 'database-exports', ...parts)

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sk-backup-offered-'))
    propertyValues = new PropertyValues()
    offers = new ExportOffers()
    offers.start({
      onPropertyValues: (name, cb) => propertyValues.onPropertyValues(name, cb)
    })
  })
  afterEach(async () => {
    offers.stop()
    await rm(dir, { recursive: true, force: true })
  })

  const emit = (setter: string, value: unknown) => {
    propertyValues.emitPropertyValue({
      timestamp: Date.now(),
      setter,
      name: EXPORT_OFFERS_PROPERTY,
      value
    })
  }
  const run = (otherPlugins: boolean) =>
    runAllExports({
      signalkConfigRoot: dir,
      signalkBaseUrl: 'http://127.0.0.1:3000',
      transportFor: (pluginId) => offers.transportFor(pluginId),
      offeringPlugins: () => offers.offeringPlugins(),
      enabled: { otherPlugins }
    })

  it('exports each offering plugin under its own id', async () => {
    emit('tracks', filesOffer({ 'tracks.db': 'db-bytes' }))
    const results = await run(true)

    expect(results.map((r) => r.pluginId)).toEqual(['tracks'])
    expect(await readFile(staged('tracks', 'tracks.db'), 'utf8')).toBe('db-bytes')
  })

  it('leaves plugins with an exporter of their own to it', async () => {
    emit('signalk-database', filesOffer({ 'x.db': 'x' }, 'signalk-database'))
    expect(await run(true)).toEqual([])
  })

  it('warns about a failing plugin and goes on with the others', async () => {
    emit('broken', {
      ...filesOffer({}, 'broken'),
      getJson: () => Promise.reject(new Error('stopped'))
    })
    emit('tracks', filesOffer({ 'tracks.db': 'db-bytes' }))
    const warnings: string[] = []
    const results = await runAllExports({
      signalkConfigRoot: dir,
      signalkBaseUrl: 'http://127.0.0.1:3000',
      transportFor: (pluginId) => offers.transportFor(pluginId),
      offeringPlugins: () => offers.offeringPlugins(),
      warn: (m) => warnings.push(m),
      enabled: { otherPlugins: true }
    })

    expect(results.map((r) => r.pluginId)).toEqual(['tracks'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('broken')
  })

  it('warns when a plugin fails after answering its detection', async () => {
    let listings = 0
    emit('tracks', {
      ...filesOffer({ 'tracks.db': 'db-bytes' }),
      getJson: () =>
        listings++ === 0
          ? Promise.resolve({ files: [{ name: 'tracks.db' }] })
          : Promise.reject(new Error('stopped meanwhile'))
    })
    const warnings: string[] = []
    const results = await runAllExports({
      signalkConfigRoot: dir,
      signalkBaseUrl: 'http://127.0.0.1:3000',
      transportFor: (pluginId) => offers.transportFor(pluginId),
      offeringPlugins: () => offers.offeringPlugins(),
      warn: (m) => warnings.push(m),
      enabled: { otherPlugins: true }
    })

    expect(results).toEqual([])
    expect(warnings).toEqual(['[db-export] tracks failed: stopped meanwhile'])
  })

  it('exports nothing while the setting is off', async () => {
    emit('tracks', filesOffer({ 'tracks.db': 'db-bytes' }))
    expect(await run(false)).toEqual([])
  })
})
