import { describe, it, expect, afterEach, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Plugin } from '@signalk/server-api'
import createPlugin from '../src/index.js'
import type { BackupServerAPI } from '../src/types.js'

// External mode is the seam that exercises the real start()/stop() without a container runtime.

const servers: http.Server[] = []
const tempDirs: string[] = []

function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  servers.push(server)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

/** The Signal K app the plugin starts against: options save at once, and the subscription manager never delivers, so no link state is known. */
function makeApp(dataDir: string) {
  return {
    debug: vi.fn(),
    error: vi.fn(),
    setPluginStatus: vi.fn(),
    setPluginError: vi.fn(),
    savePluginOptions: vi.fn((_opts: unknown, cb: (err: null) => void) => {
      cb(null)
    }),
    getDataDirPath: () => dataDir,
    onPropertyValues: () => () => undefined,
    subscriptionmanager: { subscribe: vi.fn(), unsubscribe: vi.fn() },
    handleMessage: vi.fn(),
    setProviderStatus: vi.fn(),
    setProviderError: vi.fn()
  }
}

async function startPlugin(
  externalUrl: string
): Promise<{ plugin: Plugin; app: ReturnType<typeof makeApp> }> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sk-backup-test-'))
  tempDirs.push(dataDir)
  const app = makeApp(dataDir)
  const plugin = createPlugin(app as unknown as BackupServerAPI)
  plugin.start({ managedContainer: false, externalUrl, emitSignalKDeltas: false }, () => undefined)
  return { plugin, app }
}

async function until(predicate: () => boolean, budgetMs = 4000): Promise<boolean> {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return predicate()
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections()
          s.close(() => {
            resolve()
          })
        })
    )
  )
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe('startup leaves the server settings alone', () => {
  // The server's own defaults cover a fresh install, and PUT /api/settings rejects schedule keys anyway.
  it('finishes startup without calling /api/settings', async () => {
    let healthHits = 0
    const settingsCalls: string[] = []
    const base = await listen((req, res) => {
      if (req.url?.startsWith('/api/health')) {
        healthHits++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok' }))
        return
      }
      if (req.url?.startsWith('/api/settings')) settingsCalls.push(`${req.method} ${req.url}`)
      res.writeHead(404)
      res.end()
    })

    const { plugin, app } = await startPlugin(base)

    // The emitter starts last, so its debug line marks the end of startup.
    const finished = await until(() =>
      app.debug.mock.calls.some((c) => String(c[0]).includes('not starting subscriber'))
    )
    // Read before stop(), which sets "Stopped".
    const statuses = app.setPluginStatus.mock.calls.map((c) => String(c[0]))
    await plugin.stop()

    expect(healthHits).toBeGreaterThan(0)
    expect(finished).toBe(true)
    expect(settingsCalls).toEqual([])
    expect(statuses.at(-1)).toContain('Connected to external backup-server')
    expect(app.setPluginError).not.toHaveBeenCalled()
  })
})

describe('a config save', () => {
  it('keeps the running Signal K emitter and gives it the new settings', async () => {
    const base = await listen((req, res) => {
      if (req.url?.startsWith('/api/health')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok' }))
        return
      }
      if (req.url?.startsWith('/api/backups/events/stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return
      }
      res.writeHead(404)
      res.end()
    })
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sk-backup-test-'))
    tempDirs.push(dataDir)
    const app = makeApp(dataDir)
    const plugin = createPlugin(app as unknown as BackupServerAPI)
    const debugLines = () => app.debug.mock.calls.map((c) => String(c[0]))
    const starts = () => debugLines().filter((l) => l.includes('starting SSE subscriber')).length
    const applied = () => debugLines().some((l) => l.includes('applied the new settings'))

    const settings = { managedContainer: false, externalUrl: base, emitSignalKDeltas: true }
    plugin.start({ ...settings, cloudSyncOverdueDays: 7 }, () => undefined)
    expect(await until(() => starts() === 1)).toBe(true)

    plugin.start({ ...settings, cloudSyncOverdueDays: 0 }, () => undefined)
    const reconfigured = await until(applied)
    await plugin.stop()

    expect(reconfigured).toBe(true)
    expect(starts()).toBe(1)
  })
  it('stops the emitter of a server the new settings no longer name', async () => {
    const base = await listen((req, res) => {
      if (req.url?.startsWith('/api/health')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok' }))
        return
      }
      if (req.url?.startsWith('/api/backups/events/stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return
      }
      res.writeHead(404)
      res.end()
    })
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sk-backup-test-'))
    tempDirs.push(dataDir)
    const app = makeApp(dataDir)
    const plugin = createPlugin(app as unknown as BackupServerAPI)
    const debugLines = () => app.debug.mock.calls.map((c) => String(c[0]))

    const settings = { managedContainer: false, emitSignalKDeltas: true, cloudSyncOverdueDays: 7 }
    plugin.start({ ...settings, externalUrl: base }, () => undefined)
    expect(await until(() => debugLines().some((l) => l.includes('starting SSE subscriber')))).toBe(
      true
    )

    plugin.start({ ...settings, externalUrl: '' }, () => undefined)
    const stopped = debugLines().some((l) => l.includes('[signalk-deltas] stopped'))
    await plugin.stop()

    expect(stopped).toBe(true)
  })

  it('gives the emitter the new settings even when the server no longer answers', async () => {
    let answering = true
    const base = await listen((req, res) => {
      if (!answering) return
      if (req.url?.startsWith('/api/health')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok' }))
        return
      }
      if (req.url?.startsWith('/api/backups/events/stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return
      }
      res.writeHead(404)
      res.end()
    })
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sk-backup-test-'))
    tempDirs.push(dataDir)
    const app = makeApp(dataDir)
    const plugin = createPlugin(app as unknown as BackupServerAPI)
    const debugLines = () => app.debug.mock.calls.map((c) => String(c[0]))

    const settings = { managedContainer: false, externalUrl: base }
    plugin.start({ ...settings, emitSignalKDeltas: true, cloudSyncOverdueDays: 7 }, () => undefined)
    expect(await until(() => debugLines().some((l) => l.includes('starting SSE subscriber')))).toBe(
      true
    )

    answering = false
    plugin.start({ ...settings, emitSignalKDeltas: false }, () => undefined)
    const stopped = debugLines().some((l) => l.includes('[signalk-deltas] stopped'))
    await plugin.stop()

    expect(stopped).toBe(true)
  })
})

describe('startup retry', () => {
  // waitForReady(15s) polls internally before rejecting, so assert on the probing rather than onAttemptFailed.
  it('keeps probing an unreachable server instead of giving up', async () => {
    let probes = 0
    // Accepts the connection but never answers, so probes hit the client-side timeout.
    const base = await listen(() => {
      probes++
    })
    const { plugin, app } = await startPlugin(base)

    // More than one probe proves it is looping, not failing once and stopping.
    const looping = await until(() => probes >= 2, 8000)
    await plugin.stop()

    expect(looping).toBe(true)
    // Still pending, not abandoned: no terminal "ready" status was ever set.
    const statuses = app.setPluginStatus.mock.calls.map((c) => String(c[0]))
    expect(statuses.filter((s) => s.includes('Connected to external'))).toHaveLength(0)
  })

  // Budget: probing phase plus the post-stop quiet window.
  it('stop() halts the probing', { timeout: 20_000 }, async () => {
    let probes = 0
    const base = await listen(() => {
      probes++
    })
    const { plugin, app } = await startPlugin(base)
    expect(await until(() => probes >= 2, 8000)).toBe(true)

    await plugin.stop()
    const afterStop = probes
    // Exceeds a probe's 2s timeout plus the 1s retry interval, so a late probe cannot make this flaky.
    await new Promise((r) => setTimeout(r, 3500))

    expect(probes).toBe(afterStop)
    expect(app.setPluginStatus).toHaveBeenCalledWith('Stopped')
  })

  // Budget: two probe phases plus the post-stop quiet window.
  it('a restart does not leave the previous attempt running', { timeout: 20_000 }, async () => {
    let probes = 0
    const base = await listen(() => {
      probes++
    })
    const { plugin, app } = await startPlugin(base)
    expect(await until(() => probes >= 2, 8000)).toBe(true)

    // Restart without an intervening stop(): start() must retire the previous attempt.
    plugin.start(
      { managedContainer: false, externalUrl: base, emitSignalKDeltas: false },
      () => undefined
    )
    expect(await until(() => probes >= 4, 8000)).toBe(true)
    await plugin.stop()

    const afterStop = probes
    // Same margin as above: 2s probe timeout + 1s retry interval.
    await new Promise((r) => setTimeout(r, 3500))
    // One stop() must silence everything; a leaked first loop would keep going.
    expect(probes).toBe(afterStop)
    expect(app.setPluginStatus).toHaveBeenCalledWith('Stopped')
  })
})

describe('stop() during an in-flight health request', () => {
  it('aborts the open request rather than waiting out its 2s timeout', async () => {
    let opened = 0
    let clientGone = 0
    // Never responds, so the request stays open until something aborts it.
    const base = await listen((req) => {
      opened++
      req.on('aborted', () => {
        clientGone++
      })
      req.socket.on('close', () => {
        clientGone++
      })
    })

    const { plugin } = await startPlugin(base)
    expect(await until(() => opened >= 1, 8000)).toBe(true)

    const t0 = Date.now()
    await plugin.stop()
    expect(await until(() => clientGone >= 1, 3000)).toBe(true)
    // Well under the 2s request timeout, so the abort reached the fetch rather than it timing out.
    expect(Date.now() - t0).toBeLessThan(1500)
  })
})

describe('external mode misconfiguration', () => {
  it('reports a clear error when externalUrl is empty', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sk-backup-test-'))
    tempDirs.push(dataDir)
    const app = makeApp(dataDir)
    const plugin = createPlugin(app as unknown as BackupServerAPI)

    plugin.start({ managedContainer: false, externalUrl: '  ' }, () => undefined)
    const reported = await until(() =>
      app.setPluginError.mock.calls.some((c) => String(c[0]).includes('externalUrl is empty'))
    )
    await plugin.stop()

    expect(reported).toBe(true)
  })
})
