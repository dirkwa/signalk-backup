import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { atomicWrite } from '../src/database-export/transport.js'

describe('atomicWrite', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sk-backup-atomic-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('counts the bytes written, also for text chunks', async () => {
    const file = join(dir, 'out.txt')
    const bytes = await atomicWrite(Readable.from(['é', 'ab']), file)

    expect(bytes).toBe(4)
    expect(await readFile(file, 'utf8')).toBe('éab')
  })

  it('leaves no partial file when the source fails', async () => {
    const failing = Readable.from(
      (function* () {
        yield Buffer.from('part')
        throw new Error('copy failed')
      })()
    )

    await expect(atomicWrite(failing, join(dir, 'out.bin'))).rejects.toThrow('copy failed')
    expect(await readdir(dir)).toEqual([])
  })

  it('fails a source that stops sending without ending, and removes the partial', async () => {
    const stalled = new Readable({ read() {} })
    stalled.push('part')
    const file = join(dir, 'out.bin')

    await expect(atomicWrite(stalled, file, { idleMs: 50 })).rejects.toThrow('no data for 0.05 s')
    expect(stalled.destroyed).toBe(true)
    expect(await readdir(dir)).toEqual([])
  })

  it('lets a slow but steady source finish', async () => {
    const steady = Readable.from(
      (async function* () {
        for (let i = 0; i < 5; i++) {
          await new Promise((resolve) => setTimeout(resolve, 30))
          yield Buffer.from('x')
        }
      })()
    )

    expect(await atomicWrite(steady, join(dir, 'out.bin'), { idleMs: 50 })).toBe(5)
  })
})
