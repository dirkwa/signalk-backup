// WHY: drive the SSE→delta translator with synthetic events; verifies the exact handleMessage
// calls a real backup-server scheduler tick would produce, plus the failure/overdue/storageLow
// hysteresis transitions.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  __test_only__,
  startSignalKEmitter,
  stopSignalKEmitter,
  type BackupCompletedEvent
} from '../src/signalk-deltas.js'
import type { CloudSyncStatus } from '../src/backup-client.js'
import type { BackupServerAPI } from '../src/types.js'

function makeApp(): { app: BackupServerAPI; handleMessage: ReturnType<typeof vi.fn> } {
  const handleMessage = vi.fn()
  const debug = vi.fn()
  const app = {
    selfId: 'self-vessel-uuid',
    handleMessage,
    debug,
    error: vi.fn(),
    setPluginStatus: vi.fn(),
    setPluginError: vi.fn(),
    getDataDirPath: () => '/tmp'
  } as unknown as BackupServerAPI
  return { app, handleMessage }
}

function baseEvent(overrides: Partial<BackupCompletedEvent> = {}): BackupCompletedEvent {
  return {
    type: 'backup-completed',
    tier: 'hourly',
    timestamp: '2026-05-21T12:00:00.000Z',
    localResult: 'success',
    localBytes: 4096,
    backupId: 'snap-1',
    freeBytes: 800,
    totalBytes: 1000,
    nextScheduled: {
      hourly: '2026-05-21T13:00:00.000Z',
      daily: '2026-05-22T00:00:00.000Z',
      weekly: '2026-05-24T00:00:00.000Z'
    },
    ...overrides
  }
}

interface DeltaUpdate {
  timestamp?: string
  values?: Array<{ path: string; value: unknown }>
  meta?: Array<{ path: string; value: Record<string, unknown> }>
}
interface Delta {
  context: string
  updates: DeltaUpdate[]
}

function metricsDelta(handleMessage: ReturnType<typeof vi.fn>): Delta {
  // The metrics delta is the one that carries server.backup.lastRunTimestamp.
  const found = handleMessage.mock.calls
    .map((c) => c[1] as Delta)
    .find((d) =>
      d.updates.some((u) => u.values?.some((v) => v.path === 'server.backup.lastRunTimestamp'))
    )
  if (!found) throw new Error('no metrics delta emitted')
  return found
}

function lastOf<T>(arr: T[]): T {
  const v = arr[arr.length - 1]
  if (v === undefined) throw new Error('expected non-empty array')
  return v
}

function findValue(d: Delta, path: string): unknown {
  for (const u of d.updates) {
    for (const v of u.values ?? []) {
      if (v.path === path) return v.value
    }
  }
  return undefined
}

function deltasForPath(handleMessage: ReturnType<typeof vi.fn>, path: string): Array<Delta> {
  return handleMessage.mock.calls
    .filter((c) => {
      const d = c[1] as Delta
      return d.updates.some((u) => u.values?.some((v) => v.path === path))
    })
    .map((c) => c[1] as Delta)
}

let setup: ReturnType<typeof makeApp>
let state: ReturnType<typeof __test_only__.bootstrap>

beforeEach(() => {
  setup = makeApp()
  state = __test_only__.bootstrap(setup.app)
})

describe('emitMetrics', () => {
  it('emits the four metric paths plus tier on a successful run', () => {
    __test_only__.handleEvent(state, baseEvent())
    const d = metricsDelta(setup.handleMessage)
    expect(d.context).toBe('vessels.self-vessel-uuid')
    expect(findValue(d, 'server.backup.lastRunTimestamp')).toBe('2026-05-21T12:00:00.000Z')
    expect(findValue(d, 'server.backup.lastStatus')).toBe('success')
    expect(findValue(d, 'server.backup.lastRunBytes')).toBe(4096)
    expect(findValue(d, 'server.backup.lastRunTier')).toBe('hourly')
    expect(findValue(d, 'server.backup.nextScheduledTimestamp')).toBe('2026-05-21T13:00:00.000Z')
  })

  it('lastStatus is failure when cloud sync failed but local succeeded', () => {
    __test_only__.handleEvent(
      state,
      baseEvent({ cloudResult: 'failure', cloudTarget: 'gdrive', cloudError: '403' })
    )
    const d = metricsDelta(setup.handleMessage)
    expect(findValue(d, 'server.backup.lastStatus')).toBe('failure')
  })

  it('lastRunBytes is 0 when the server omits localBytes', () => {
    __test_only__.handleEvent(state, baseEvent({ localResult: 'failure', localBytes: undefined }))
    const d = metricsDelta(setup.handleMessage)
    expect(findValue(d, 'server.backup.lastRunBytes')).toBe(0)
  })

  it('emits meta only once per process', () => {
    __test_only__.handleEvent(state, baseEvent())
    const first = metricsDelta(setup.handleMessage)
    const hasMeta1 = first.updates.some((u) => u.meta && u.meta.length > 0)
    expect(hasMeta1).toBe(true)

    // Clear and emit again; the second metrics delta should NOT have meta.
    setup.handleMessage.mockClear()
    __test_only__.handleEvent(state, baseEvent())
    const second = metricsDelta(setup.handleMessage)
    const hasMeta2 = second.updates.some((u) => u.meta && u.meta.length > 0)
    expect(hasMeta2).toBe(false)
  })

  it('declares every published metric path never stale', () => {
    __test_only__.handleEvent(state, baseEvent())
    const d = metricsDelta(setup.handleMessage)
    const published = d.updates.flatMap((u) => (u.values ?? []).map((v) => v.path))
    const meta = d.updates.flatMap((u) => u.meta ?? [])
    expect(published.length).toBeGreaterThan(0)
    for (const path of published) {
      expect(meta.find((m) => m.path === path)?.value).toMatchObject({
        updateContract: 'event',
        timeout: 0
      })
    }
  })

  it('nextScheduledTimestamp is the earliest of the three tiers', () => {
    __test_only__.handleEvent(
      state,
      baseEvent({
        nextScheduled: {
          hourly: '2026-05-21T14:00:00.000Z',
          daily: '2026-05-21T13:30:00.000Z',
          weekly: '2026-05-21T13:00:00.000Z'
        }
      })
    )
    const d = metricsDelta(setup.handleMessage)
    expect(findValue(d, 'server.backup.nextScheduledTimestamp')).toBe('2026-05-21T13:00:00.000Z')
  })
})

describe('notifications.server.backup.failed', () => {
  it('raises alert with both targets in the message when both fail', () => {
    __test_only__.handleEvent(
      state,
      baseEvent({
        localResult: 'failure',
        localError: 'ENOSPC',
        cloudResult: 'failure',
        cloudTarget: 'gdrive',
        cloudError: '403 quota'
      })
    )
    const failedDeltas = deltasForPath(setup.handleMessage, 'notifications.server.backup.failed')
    expect(failedDeltas.length).toBeGreaterThan(0)
    const value = findValue(lastOf(failedDeltas), 'notifications.server.backup.failed') as {
      state: string
      message: string
      method: string[]
    }
    expect(value.state).toBe('alert')
    expect(value.message).toContain('Local Kopia: ENOSPC')
    expect(value.message).toContain('gdrive: 403 quota')
    expect(value.method).toEqual(['visual'])
  })

  it('clears (state: normal) after the next successful run', () => {
    __test_only__.handleEvent(
      state,
      baseEvent({ localResult: 'failure', localError: 'kopia exit 1' })
    )
    // Drain to the next event.
    __test_only__.handleEvent(state, baseEvent())
    const all = deltasForPath(setup.handleMessage, 'notifications.server.backup.failed')
    // First emission was the alert; second is the clear.
    expect(all.length).toBe(2)
    const cleared = findValue(lastOf(all), 'notifications.server.backup.failed') as {
      state: string
    }
    expect(cleared.state).toBe('normal')
  })

  it('does not re-emit `clear` on subsequent healthy events', () => {
    __test_only__.handleEvent(state, baseEvent({ localResult: 'failure', localError: 'x' }))
    __test_only__.handleEvent(state, baseEvent()) // clear #1
    __test_only__.handleEvent(state, baseEvent()) // should NOT emit again
    const all = deltasForPath(setup.handleMessage, 'notifications.server.backup.failed')
    expect(all.length).toBe(2)
  })
})

describe('notifications.server.backup.overdue', () => {
  it('does not raise overdue without a prior success baseline', () => {
    __test_only__.handleEvent(state, baseEvent({ localResult: 'failure', localError: 'x' }))
    const overdue = deltasForPath(setup.handleMessage, 'notifications.server.backup.overdue')
    expect(overdue.length).toBe(0)
  })

  it('raises warn when last hourly success >2h ago', () => {
    // First a success at T=0
    __test_only__.handleEvent(state, baseEvent({ timestamp: '2026-05-21T00:00:00.000Z' }))
    // Then a failure 3 hours later — overdue evaluator should fire.
    __test_only__.handleEvent(
      state,
      baseEvent({
        timestamp: '2026-05-21T03:00:00.000Z',
        localResult: 'failure',
        localError: 'x'
      })
    )
    const overdue = deltasForPath(setup.handleMessage, 'notifications.server.backup.overdue')
    expect(overdue.length).toBeGreaterThan(0)
    const v = findValue(lastOf(overdue), 'notifications.server.backup.overdue') as {
      state: string
    }
    expect(v.state).toBe('warn')
  })
})

describe('notifications.server.backup.storageLow', () => {
  it('raises warn when freeRatio < 10%', () => {
    __test_only__.handleEvent(state, baseEvent({ freeBytes: 80, totalBytes: 1000 }))
    const storage = deltasForPath(setup.handleMessage, 'notifications.server.backup.storageLow')
    const v = findValue(lastOf(storage), 'notifications.server.backup.storageLow') as {
      state: string
      message: string
    }
    expect(v.state).toBe('warn')
    expect(v.message).toContain('% free')
  })

  it('raises alert when freeRatio < 5%', () => {
    __test_only__.handleEvent(state, baseEvent({ freeBytes: 40, totalBytes: 1000 }))
    const storage = deltasForPath(setup.handleMessage, 'notifications.server.backup.storageLow')
    const v = findValue(lastOf(storage), 'notifications.server.backup.storageLow') as {
      state: string
    }
    expect(v.state).toBe('alert')
  })

  it('hysteresis: does NOT clear at 11% after raising at 9%, but DOES clear at 12%', () => {
    __test_only__.handleEvent(state, baseEvent({ freeBytes: 90, totalBytes: 1000 })) // warn
    __test_only__.handleEvent(state, baseEvent({ freeBytes: 110, totalBytes: 1000 })) // still active
    let storage = deltasForPath(setup.handleMessage, 'notifications.server.backup.storageLow')
    expect(storage.length).toBe(1)
    __test_only__.handleEvent(state, baseEvent({ freeBytes: 120, totalBytes: 1000 })) // clear at exactly 12%
    storage = deltasForPath(setup.handleMessage, 'notifications.server.backup.storageLow')
    expect(storage.length).toBe(2)
    const v = findValue(lastOf(storage), 'notifications.server.backup.storageLow') as {
      state: string
    }
    expect(v.state).toBe('normal')
  })

  it('skips entirely when totalBytes === 0 (statfs failed on the server)', () => {
    __test_only__.handleEvent(state, baseEvent({ freeBytes: 0, totalBytes: 0 }))
    const storage = deltasForPath(setup.handleMessage, 'notifications.server.backup.storageLow')
    expect(storage.length).toBe(0)
  })
})

describe('ignores non-backup-completed events', () => {
  it('drops events with a different type field silently', () => {
    __test_only__.handleEvent(state, {
      ...baseEvent(),
      // @ts-expect-error — intentional wrong type
      type: 'something-else'
    })
    expect(setup.handleMessage).not.toHaveBeenCalled()
  })
})

describe('notifications.server.backup.cloudSyncOverdue', () => {
  const PATH = 'notifications.server.backup.cloudSyncOverdue'
  const DAY = 24 * 60 * 60 * 1000
  const NOW = Date.parse('2026-05-21T12:00:00.000Z')

  function cloud(overrides: Partial<CloudSyncStatus> = {}): CloudSyncStatus {
    return {
      configured: true,
      syncMode: 'after_backup',
      syncFrequency: 'daily',
      lastSync: new Date(NOW - DAY).toISOString(),
      lastSyncError: null,
      ...overrides
    }
  }

  function lastCloudValue(): { state: string; message: string } {
    return findValue(lastOf(deltasForPath(setup.handleMessage, PATH)), PATH) as {
      state: string
      message: string
    }
  }

  it('stays quiet while the last good sync is within the configured days', () => {
    __test_only__.evaluateCloudSync(state, cloud(), NOW)
    expect(deltasForPath(setup.handleMessage, PATH).length).toBe(0)
  })

  it('warns once the last good sync is older, naming the last error', () => {
    __test_only__.evaluateCloudSync(
      state,
      cloud({ lastSync: new Date(NOW - 8 * DAY).toISOString(), lastSyncError: 'quota exceeded' }),
      NOW
    )
    const v = lastCloudValue()
    expect(v.state).toBe('warn')
    expect(v.message).toContain('8 days old')
    expect(v.message).toContain('quota exceeded')
  })

  it('sends the warning again only when the age in days changes', () => {
    const status = cloud({ lastSync: new Date(NOW - 8 * DAY).toISOString() })
    __test_only__.evaluateCloudSync(state, status, NOW)
    __test_only__.evaluateCloudSync(state, status, NOW + 60 * 60 * 1000)
    expect(deltasForPath(setup.handleMessage, PATH).length).toBe(1)
    __test_only__.evaluateCloudSync(state, status, NOW + DAY)
    expect(deltasForPath(setup.handleMessage, PATH).length).toBe(2)
  })

  it('clears after a good sync', () => {
    __test_only__.evaluateCloudSync(
      state,
      cloud({ lastSync: new Date(NOW - 8 * DAY).toISOString() }),
      NOW
    )
    __test_only__.evaluateCloudSync(state, cloud({ lastSync: new Date(NOW).toISOString() }), NOW)
    expect(lastCloudValue().state).toBe('normal')
  })

  it('gives a weekly schedule two weeks before warning', () => {
    const weekly = { syncMode: 'scheduled', syncFrequency: 'weekly' } as const
    __test_only__.evaluateCloudSync(
      state,
      cloud({ ...weekly, lastSync: new Date(NOW - 10 * DAY).toISOString() }),
      NOW
    )
    expect(deltasForPath(setup.handleMessage, PATH).length).toBe(0)
    __test_only__.evaluateCloudSync(
      state,
      cloud({ ...weekly, lastSync: new Date(NOW - 15 * DAY).toISOString() }),
      NOW
    )
    expect(lastCloudValue().state).toBe('warn')
  })

  it('ignores manual sync, an unconfigured provider and the setting at 0', () => {
    const old = new Date(NOW - 30 * DAY).toISOString()
    __test_only__.evaluateCloudSync(state, cloud({ lastSync: old, syncMode: 'manual' }), NOW)
    __test_only__.evaluateCloudSync(state, cloud({ lastSync: old, configured: false }), NOW)
    const off = __test_only__.bootstrap(setup.app, 0)
    __test_only__.evaluateCloudSync(off, cloud({ lastSync: old }), NOW)
    expect(deltasForPath(setup.handleMessage, PATH).length).toBe(0)
  })

  it('counts from when the plugin started watching when no sync ever succeeded', () => {
    const watching = __test_only__.bootstrap(setup.app, 7, NOW - 8 * DAY)
    __test_only__.evaluateCloudSync(watching, cloud({ lastSync: null }), NOW)
    expect(lastCloudValue().message).toContain('8 days the plugin has been watching')
  })

  describe('across a config save', () => {
    afterEach(() => {
      stopSignalKEmitter()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    })

    it('keeps the last successes and raised notifications of the running emitter', async () => {
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined
      const fetchMock = vi.fn((url: string) => {
        if (url.endsWith('/api/cloud/status')) return new Promise(() => undefined)
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller
          }
        })
        return Promise.resolve(
          new Response(body, { headers: { 'content-type': 'text/event-stream' } })
        )
      })
      vi.stubGlobal('fetch', fetchMock)
      const send = (event: BackupCompletedEvent) => {
        stream?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
      }
      const stateOf = (path: string) => {
        const deltas = deltasForPath(setup.handleMessage, path)
        if (deltas.length === 0) return undefined
        return (findValue(lastOf(deltas), path) as { state: string }).state
      }
      const FAILED = 'notifications.server.backup.failed'
      const OVERDUE = 'notifications.server.backup.overdue'

      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 7
      })
      await vi.waitFor(() => {
        expect(stream).toBeDefined()
      })
      const runs = () => deltasForPath(setup.handleMessage, 'server.backup.lastRunTimestamp').length
      send(baseEvent({ timestamp: '2026-05-21T00:00:00.000Z' }))
      await vi.waitFor(() => {
        expect(runs()).toBe(1)
      })

      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 0
      })
      send(
        baseEvent({
          timestamp: '2026-05-21T03:00:00.000Z',
          localResult: 'failure',
          localError: 'kopia exit 1'
        })
      )
      await vi.waitFor(() => {
        expect(stateOf(FAILED)).toBe('alert')
      })
      expect(stateOf(OVERDUE)).toBe('warn')

      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 7
      })
      send(baseEvent({ timestamp: '2026-05-21T04:00:00.000Z' }))
      await vi.waitFor(() => {
        expect(stateOf(FAILED)).toBe('normal')
      })
      expect(stateOf(OVERDUE)).toBe('normal')
      expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/stream'))).toHaveLength(1)
    })

    it('applies a new cloud sync threshold to the running emitter', async () => {
      vi.useFakeTimers({ now: NOW })
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) =>
          url.endsWith('/api/cloud/status')
            ? Promise.resolve(
                new Response(
                  JSON.stringify(cloud({ lastSync: new Date(NOW - 8 * DAY).toISOString() })),
                  { headers: { 'content-type': 'application/json' } }
                )
              )
            : new Promise(() => undefined)
        )
      )
      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 0
      })
      await vi.advanceTimersByTimeAsync(60 * 1000)
      expect(deltasForPath(setup.handleMessage, PATH)).toHaveLength(0)

      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 7
      })
      await vi.advanceTimersByTimeAsync(60 * 1000)
      expect(lastCloudValue().state).toBe('warn')

      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 0
      })
      expect(lastCloudValue().state).toBe('normal')
    })
  })

  describe('when the emitter stops', () => {
    afterEach(() => {
      stopSignalKEmitter()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    })

    it('clears the notifications it raised, since no emitter that follows can', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) => {
          if (url.endsWith('/api/cloud/status')) return new Promise(() => undefined)
          const event = baseEvent({ localResult: 'failure', localError: 'kopia exit 1' })
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
            }
          })
          return Promise.resolve(
            new Response(body, { headers: { 'content-type': 'text/event-stream' } })
          )
        })
      )
      const FAILED = 'notifications.server.backup.failed'
      const failedState = () =>
        (findValue(lastOf(deltasForPath(setup.handleMessage, FAILED)), FAILED) as { state: string })
          .state
      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 0
      })
      await vi.waitFor(() => {
        expect(failedState()).toBe('alert')
      })

      startSignalKEmitter(setup.app, 'http://other', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 0
      })
      expect(failedState()).toBe('normal')
    })

    it('clears its warning, since no emitter checks it any more', async () => {
      vi.useFakeTimers({ now: NOW })
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string, init?: { signal?: AbortSignal }) =>
          url.endsWith('/api/cloud/status')
            ? Promise.resolve(
                new Response(
                  JSON.stringify(cloud({ lastSync: new Date(NOW - 8 * DAY).toISOString() })),
                  { headers: { 'content-type': 'application/json' } }
                )
              )
            : new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  reject(new Error('aborted'))
                })
              })
        )
      )
      startSignalKEmitter(setup.app, 'http://test', {
        emitSignalKDeltas: true,
        cloudSyncOverdueDays: 7
      })
      await vi.advanceTimersByTimeAsync(60 * 1000)
      expect(lastCloudValue().state).toBe('warn')

      stopSignalKEmitter()
      expect(lastCloudValue().state).toBe('normal')
    })
  })
})
