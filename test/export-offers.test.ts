import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { PropertyValues } from '@signalk/server-api'
import { EXPORT_OFFERS_PROPERTY, ExportOffers } from '../src/database-export/offers.js'
import { runAllExports } from '../src/database-export/index.js'

const MODIFIED_AT = '2026-12-24T00:00:00.000Z'

function databaseOffer(pluginId = 'signalk-database', content = 'sqlite-bytes') {
  return {
    apiVersion: 1,
    pluginId,
    getJson: (path: readonly string[]) =>
      Promise.resolve(
        path[0] === 'databases'
          ? { databases: [{ id: 'alpha', bytes: content.length, modifiedAt: MODIFIED_AT }] }
          : null
      ),
    getStream: () => Promise.resolve(Readable.from([Buffer.from(content)]))
  }
}

describe('ExportOffers', () => {
  let propertyValues: PropertyValues
  let offers: ExportOffers
  const app = {
    onPropertyValues: (name: string, cb: (values: unknown[]) => void) =>
      propertyValues.onPropertyValues(name, cb)
  }
  const emit = (setter: string, value: unknown) => {
    propertyValues.emitPropertyValue({
      timestamp: Date.now(),
      setter,
      name: EXPORT_OFFERS_PROPERTY,
      value
    })
  }

  beforeEach(() => {
    propertyValues = new PropertyValues()
    offers = new ExportOffers()
  })
  afterEach(() => {
    offers.stop()
  })

  it('sees an offer made before it started', () => {
    emit('signalk-database', databaseOffer())
    offers.start(app)
    expect(offers.transportFor('signalk-database')).toBeDefined()
  })

  it('sees an offer made after it started', () => {
    offers.start(app)
    expect(offers.transportFor('signalk-database')).toBeUndefined()
    emit('signalk-database', databaseOffer())
    expect(offers.transportFor('signalk-database')).toBeDefined()
  })

  it('uses the latest offer of a plugin', async () => {
    emit('signalk-database', databaseOffer('signalk-database', 'old'))
    emit('signalk-database', databaseOffer('signalk-database', 'new'))
    offers.start(app)
    const stream = await offers.transportFor('signalk-database')?.getStream(['alpha'], {
      signal: AbortSignal.timeout(1000)
    })
    const chunks: Buffer[] = []
    for await (const chunk of stream ?? []) chunks.push(chunk as Buffer)
    expect(Buffer.concat(chunks).toString()).toBe('new')
  })

  it('ignores an offer for another plugin than the one making it', () => {
    emit('some-other-plugin', databaseOffer('signalk-database'))
    offers.start(app)
    expect(offers.transportFor('signalk-database')).toBeUndefined()
  })

  it('ignores offers of an API version it does not know', () => {
    emit('signalk-database', { ...databaseOffer(), apiVersion: 2 })
    emit('signalk-questdb', { apiVersion: 1, pluginId: 'signalk-questdb' })
    offers.start(app)
    expect(offers.transportFor('signalk-database')).toBeUndefined()
    expect(offers.transportFor('signalk-questdb')).toBeUndefined()
  })

  it('forgets the offers when stopped', () => {
    emit('signalk-database', databaseOffer())
    offers.start(app)
    offers.stop()
    expect(offers.transportFor('signalk-database')).toBeUndefined()
  })

  it('rejects a stream that is not readable', async () => {
    emit('signalk-database', {
      ...databaseOffer(),
      getStream: () => Promise.resolve('not a stream')
    })
    offers.start(app)
    await expect(
      offers
        .transportFor('signalk-database')
        ?.getStream(['alpha'], { signal: AbortSignal.timeout(1000) })
    ).rejects.toThrow('no readable stream')
  })
})

describe('runAllExports with an in-process offer', () => {
  let dir: string
  const realFetch = globalThis.fetch

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sk-backup-offers-'))
    // Loopback HTTP is what a secured server refuses; the offer must not need it.
    globalThis.fetch = () => Promise.reject(new Error('HTTP 401'))
  })
  afterEach(async () => {
    globalThis.fetch = realFetch
    await rm(dir, { recursive: true, force: true })
  })

  it('exports without any HTTP request', async () => {
    const offer = databaseOffer()
    const warnings: string[] = []
    const results = await runAllExports({
      signalkConfigRoot: dir,
      signalkBaseUrl: 'http://127.0.0.1:3000',
      transportFor: (pluginId) => (pluginId === offer.pluginId ? offer : undefined),
      warn: (m) => warnings.push(m),
      enabled: { signalkDatabase: true }
    })

    expect(warnings).toEqual([])
    expect(results.map((r) => r.pluginId)).toEqual(['signalk-database'])
    const written = await readFile(
      join(
        dir,
        'plugin-config-data',
        'signalk-backup',
        'database-exports',
        'signalk-database',
        'alpha',
        'db.sqlite'
      ),
      'utf8'
    )
    expect(written).toBe('sqlite-bytes')
  })

  it('names the way the plugin was asked, even if its offer changes meanwhile', async () => {
    const offer = {
      ...databaseOffer(),
      getJson: () => Promise.reject(new Error('signalk-database is not running'))
    }
    let asked = 0
    const warnings: string[] = []
    await runAllExports({
      signalkConfigRoot: dir,
      signalkBaseUrl: 'http://127.0.0.1:3000',
      transportFor: () => (asked++ === 0 ? offer : undefined),
      warn: (m) => warnings.push(m),
      enabled: { signalkDatabase: true }
    })

    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('did not answer')
  })

  it('says the plugin did not answer when its offer fails', async () => {
    const offer = {
      ...databaseOffer(),
      getJson: () => Promise.reject(new Error('signalk-database is not running'))
    }
    const warnings: string[] = []
    await runAllExports({
      signalkConfigRoot: dir,
      signalkBaseUrl: 'http://127.0.0.1:3000',
      transportFor: () => offer,
      warn: (m) => warnings.push(m),
      enabled: { signalkDatabase: true }
    })

    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('did not answer')
    expect(warnings[0]).not.toContain('http://127.0.0.1:3000')
  })
})
