// WHY: translate backup-server SSE events into SignalK deltas (issue #33); scheduled runs only.

import { BackupClient, type CloudSyncStatus } from './backup-client.js'
import type { BackupServerAPI } from './types.js'

export type BackupTier = 'hourly' | 'daily' | 'weekly' | 'startup'

export interface BackupCompletedEvent {
  type: 'backup-completed'
  tier: BackupTier
  timestamp: string
  localResult: 'success' | 'failure'
  localError?: string
  localBytes?: number
  backupId?: string
  cloudResult?: 'success' | 'failure' | 'skipped'
  cloudError?: string
  cloudTarget?: 'gdrive' | 'smb' | 'local'
  freeBytes: number
  totalBytes: number
  nextScheduled: { hourly: string; daily: string; weekly: string }
}

const METRIC_BASE = 'server.backup'
const NOTIF_BASE = 'notifications.server.backup'

// Hysteresis band so a disk hovering at the boundary doesn't flap warn/normal repeatedly.
// Threshold values are documented in README.md "SignalK paths published" — keep in sync.
const STORAGE_LOW_WARN = 0.1 // <10% free → warn
const STORAGE_LOW_ALERT = 0.05 // <5% free → alert
const STORAGE_LOW_CLEAR = 0.12 // ≥12% free → clear

const TIER_INTERVAL_MS: Record<BackupTier, number> = {
  hourly: 60 * 60 * 1000,
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
  startup: 0 // never overdue: triggers only on server start
}

// Documented in README.md "SignalK paths published" — keep in sync.
const OVERDUE_MULTIPLIER = 2

const DAY_MS = 24 * 60 * 60 * 1000
// Scheduled cloud syncs send no event, so the plugin asks the server every hour.
const CLOUD_CHECK_MS = 60 * 60 * 1000
const CLOUD_FIRST_CHECK_MS = 60 * 1000

type NotificationKey = 'failed' | 'overdue' | 'storageLow' | 'cloudSyncOverdue'

export interface SignalKEmitterConfig {
  emitSignalKDeltas: boolean
  /** 0 turns the cloud sync warning off. */
  cloudSyncOverdueDays: number
}

interface DeltaEmitterState {
  app: BackupServerAPI
  baseUrl: string
  config: SignalKEmitterConfig
  abortController: AbortController
  metaEmitted: boolean
  lastSuccessByTier: Map<BackupTier, number>
  activeNotifications: Set<NotificationKey>
  reconnectTimer: NodeJS.Timeout | null
  cloudTimer: NodeJS.Timeout | null
  /** Stands in for the last good sync while the server reports none. */
  cloudWatchSince: number
  /** Whole days in the last cloudSyncOverdue message, so it is sent again once a day. */
  cloudOverdueDays: number | null
  reconnectDelayMs: number
  stopped: boolean
}

// WHY this indirection: eslint's no-unnecessary-condition narrows literal-typed
// fields to a constant within a function scope. The `stopped` flag is mutated
// from outside (stopSignalKEmitter), so reading it through a function call
// blocks the narrowing without disabling the rule project-wide.
function isStopped(s: DeltaEmitterState): boolean {
  return s.stopped
}

// WHY duck-type rather than rely on the static type: SSE input is untrusted
// JSON; a server-side rev that adds a new event type shouldn't crash the plugin.
function isBackupCompleted(e: { type: string }): boolean {
  return e.type === 'backup-completed'
}

let state: DeltaEmitterState | null = null

// WHY idempotent + reconnect: container restart / image update during run shouldn't lose deltas.
export function startSignalKEmitter(
  app: BackupServerAPI,
  baseUrl: string,
  config: SignalKEmitterConfig
): void {
  if (state) {
    // A config save keeps the emitter, so what it remembers (last successes, raised notifications) still holds.
    if (state.baseUrl === baseUrl && config.emitSignalKDeltas) {
      applySettings(state, config)
      return
    }
    stopSignalKEmitter()
  }
  if (!config.emitSignalKDeltas) {
    app.debug('[signalk-deltas] emitSignalKDeltas=false — not starting subscriber')
    return
  }

  state = {
    app,
    baseUrl,
    config,
    abortController: new AbortController(),
    metaEmitted: false,
    lastSuccessByTier: new Map(),
    activeNotifications: new Set(),
    reconnectTimer: null,
    cloudTimer: null,
    cloudWatchSince: Date.now(),
    cloudOverdueDays: null,
    reconnectDelayMs: 1_000,
    stopped: false
  }
  app.debug(`[signalk-deltas] starting SSE subscriber → ${baseUrl}/api/backups/events/stream`)
  void connect(state)
  if (config.cloudSyncOverdueDays > 0) scheduleCloudCheck(state, CLOUD_FIRST_CHECK_MS)
}

export function stopSignalKEmitter(): void {
  if (!state) return
  // No emitter that follows can clear what this one raised; it raises again what still holds.
  for (const key of [...state.activeNotifications]) clearNotification(state, key)
  state.stopped = true
  state.abortController.abort()
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer)
    state.reconnectTimer = null
  }
  if (state.cloudTimer) {
    clearTimeout(state.cloudTimer)
    state.cloudTimer = null
  }
  state.app.debug('[signalk-deltas] stopped')
  state = null
}

export function applySignalKEmitterSettings(config: SignalKEmitterConfig): void {
  if (!state) return
  if (config.emitSignalKDeltas) applySettings(state, config)
  else stopSignalKEmitter()
}

function applySettings(s: DeltaEmitterState, config: SignalKEmitterConfig): void {
  s.config = config
  if (s.cloudTimer) {
    clearTimeout(s.cloudTimer)
    s.cloudTimer = null
  }
  if (config.cloudSyncOverdueDays > 0) {
    scheduleCloudCheck(s, CLOUD_FIRST_CHECK_MS)
  } else {
    s.cloudOverdueDays = null
    clearNotification(s, 'cloudSyncOverdue')
  }
  s.app.debug('[signalk-deltas] already running — applied the new settings')
}

async function connect(s: DeltaEmitterState): Promise<void> {
  if (isStopped(s)) return
  try {
    const res = await fetch(`${s.baseUrl}/api/backups/events/stream`, {
      signal: s.abortController.signal,
      headers: { Accept: 'text/event-stream' }
    })
    if (!res.ok || !res.body) {
      throw new Error(`SSE connect failed: HTTP ${res.status}`)
    }
    s.app.debug('[signalk-deltas] SSE connected')
    s.reconnectDelayMs = 1_000 // reset backoff on a clean connect

    const reader = res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
    const decoder = new TextDecoder()
    let buffer = ''
    // SSE frames are separated by a blank line. Each frame may have multiple
    // `data:` lines (concatenated), interspersed with `:` keepalives we ignore.
    while (!isStopped(s)) {
      const { value, done } = await reader.read()
      if (done) throw new Error('SSE stream ended')
      buffer += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const dataLines = frame
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
        if (dataLines.length === 0) continue
        try {
          const event = JSON.parse(dataLines.join('\n')) as BackupCompletedEvent
          handleEvent(s, event)
        } catch (err) {
          s.app.debug(`[signalk-deltas] failed to parse SSE frame: ${(err as Error).message}`)
        }
      }
    }
  } catch (err) {
    if (isStopped(s)) return
    s.app.debug(`[signalk-deltas] SSE disconnect: ${(err as Error).message}`)
    scheduleReconnect(s)
  }
}

function scheduleReconnect(s: DeltaEmitterState): void {
  if (isStopped(s)) return
  const delay = s.reconnectDelayMs
  s.reconnectDelayMs = Math.min(s.reconnectDelayMs * 2, 30_000)
  s.reconnectTimer = setTimeout(() => {
    s.reconnectTimer = null
    s.abortController = new AbortController()
    void connect(s)
  }, delay)
}

export function handleEvent(s: DeltaEmitterState, event: BackupCompletedEvent): void {
  // Defensive: untrusted SSE input may carry a future event type the plugin doesn't know.
  if (!isBackupCompleted(event)) return

  emitMetrics(s, event)

  if (event.localResult === 'success' && event.cloudResult !== 'failure') {
    s.lastSuccessByTier.set(event.tier, Date.parse(event.timestamp))
    clearNotification(s, 'failed')
  } else {
    raiseFailedNotification(s, event)
  }

  evaluateOverdue(s, event)
  evaluateStorageLow(s, event)
}

function emitMetrics(s: DeltaEmitterState, event: BackupCompletedEvent): void {
  const lastStatus =
    event.localResult === 'success' && event.cloudResult !== 'failure' ? 'success' : 'failure'

  // The four metric paths the issue lists, plus a tier label so dashboards can split
  // by tier without parsing the message.
  const values: Array<{ path: string; value: unknown }> = [
    { path: `${METRIC_BASE}.lastRunTimestamp`, value: event.timestamp },
    { path: `${METRIC_BASE}.lastStatus`, value: lastStatus },
    { path: `${METRIC_BASE}.lastRunTier`, value: event.tier },
    { path: `${METRIC_BASE}.nextScheduledTimestamp`, value: minTimestamp(event.nextScheduled) }
  ]
  // Emit 0 on failure so dashboards always have a value; explicit omit on unknown-size
  // is handled by the server (event.localBytes undefined).
  values.push({ path: `${METRIC_BASE}.lastRunBytes`, value: event.localBytes ?? 0 })

  const updates: unknown[] = [
    {
      timestamp: event.timestamp,
      values
    }
  ]

  // Emit `meta` only once per process — first event seeds units + displayName for clients.
  if (!s.metaEmitted) {
    updates.push({ meta: metaSeed() })
    s.metaEmitted = true
  }

  s.app.handleMessage('signalk-backup', {
    context: `vessels.${s.app.selfId}` as never,
    updates: updates as never
  })
}

// Each value stands until the next run; Signal K 2.31-2.37 read only the timeout, 2.38+ the contract.
const NEVER_STALE = { updateContract: 'event', timeout: 0 } as const

function metaSeed(): Array<{ path: string; value: Record<string, unknown> }> {
  return [
    {
      path: `${METRIC_BASE}.lastRunBytes`,
      value: {
        units: 'B',
        ...NEVER_STALE,
        description: 'Size of the most recent scheduled backup',
        displayName: 'Last backup size'
      }
    },
    {
      path: `${METRIC_BASE}.lastRunTimestamp`,
      value: {
        ...NEVER_STALE,
        description: 'When the most recent scheduled backup ran',
        displayName: 'Last backup'
      }
    },
    {
      path: `${METRIC_BASE}.lastStatus`,
      value: {
        ...NEVER_STALE,
        description: 'Outcome of the most recent scheduled backup run',
        displayName: 'Backup status'
      }
    },
    {
      path: `${METRIC_BASE}.lastRunTier`,
      value: {
        ...NEVER_STALE,
        description: 'Scheduler tier that produced the most recent run',
        displayName: 'Last backup tier'
      }
    },
    {
      path: `${METRIC_BASE}.nextScheduledTimestamp`,
      value: {
        ...NEVER_STALE,
        description: 'When the next scheduled backup is due (earliest of all tiers)',
        displayName: 'Next backup'
      }
    }
  ]
}

function raiseFailedNotification(s: DeltaEmitterState, event: BackupCompletedEvent): void {
  const failedParts: string[] = []
  if (event.localResult === 'failure') {
    failedParts.push(`Local Kopia: ${event.localError ?? 'unknown error'}`)
  }
  if (event.cloudResult === 'failure') {
    const target = event.cloudTarget ?? 'cloud'
    failedParts.push(`${target}: ${event.cloudError ?? 'unknown error'}`)
  }
  const message =
    failedParts.length > 0
      ? `Backup failed — ${failedParts.join('; ')}`
      : 'Backup failed (no detail)'
  emitNotification(s, 'failed', 'alert', message, event.timestamp)
}

function evaluateOverdue(s: DeltaEmitterState, event: BackupCompletedEvent): void {
  const now = Date.parse(event.timestamp)
  let overdue: BackupTier | null = null
  for (const tier of ['hourly', 'daily', 'weekly'] as const) {
    const interval = TIER_INTERVAL_MS[tier]
    if (interval === 0) continue
    const lastSuccess = s.lastSuccessByTier.get(tier)
    if (lastSuccess === undefined) continue // no baseline yet, give it one cycle
    if (now - lastSuccess > OVERDUE_MULTIPLIER * interval) {
      overdue = tier
      break
    }
  }
  if (overdue) {
    const msg = `Scheduled ${overdue} backup is overdue (last success >${(OVERDUE_MULTIPLIER * TIER_INTERVAL_MS[overdue]) / 3_600_000}h ago)`
    emitNotification(s, 'overdue', 'warn', msg, event.timestamp)
  } else {
    clearNotification(s, 'overdue')
  }
}

function scheduleCloudCheck(s: DeltaEmitterState, delayMs: number): void {
  s.cloudTimer = setTimeout(() => {
    s.cloudTimer = null
    void checkCloudSync(s).finally(() => {
      // New settings may have scheduled the next check, or turned the check off, while this one ran.
      if (!isStopped(s) && s.cloudTimer === null && s.config.cloudSyncOverdueDays > 0) {
        scheduleCloudCheck(s, CLOUD_CHECK_MS)
      }
    })
  }, delayMs)
}

async function checkCloudSync(s: DeltaEmitterState): Promise<void> {
  try {
    const status = await new BackupClient(s.baseUrl).getCloudStatus()
    if (isStopped(s)) return
    evaluateCloudSync(s, status, Date.now())
  } catch (err) {
    // An unreachable server is not a stale cloud copy; the next check tries again.
    s.app.debug(`[signalk-deltas] cloud status check failed: ${(err as Error).message}`)
  }
}

export function evaluateCloudSync(
  s: DeltaEmitterState,
  status: CloudSyncStatus,
  now: number
): void {
  const days = s.config.cloudSyncOverdueDays
  // A manual sync runs when the user asks for it, so its age says nothing is broken.
  if (days <= 0 || !status.configured || status.syncMode === null || status.syncMode === 'manual') {
    s.cloudOverdueDays = null
    clearNotification(s, 'cloudSyncOverdue')
    return
  }
  const intervalMs =
    status.syncMode === 'scheduled' ? (status.syncFrequency === 'weekly' ? 7 : 1) * DAY_MS : 0
  const limitMs = Math.max(days * DAY_MS, OVERDUE_MULTIPLIER * intervalMs)
  const lastSync = status.lastSync === null ? Number.NaN : Date.parse(status.lastSync)
  const since = Number.isNaN(lastSync) ? s.cloudWatchSince : lastSync
  if (now - since <= limitMs) {
    s.cloudOverdueDays = null
    clearNotification(s, 'cloudSyncOverdue')
    return
  }
  const ageDays = Math.floor((now - since) / DAY_MS)
  if (s.cloudOverdueDays === ageDays) return
  s.cloudOverdueDays = ageDays
  const lead = Number.isNaN(lastSync)
    ? `No successful cloud sync in the ${ageDays} days the plugin has been watching`
    : `Cloud copy is ${ageDays} days old: last successful sync ${status.lastSync}`
  const message = status.lastSyncError ? `${lead} (last error: ${status.lastSyncError})` : lead
  emitNotification(s, 'cloudSyncOverdue', 'warn', message, new Date(now).toISOString())
}

function evaluateStorageLow(s: DeltaEmitterState, event: BackupCompletedEvent): void {
  if (event.totalBytes <= 0) {
    // Server couldn't statfs — skip rather than raise a misleading alarm.
    return
  }
  const freeRatio = event.freeBytes / event.totalBytes
  const active = s.activeNotifications.has('storageLow')

  let raisedState: 'warn' | 'alert' | null = null
  if (freeRatio < STORAGE_LOW_ALERT) raisedState = 'alert'
  else if (freeRatio < STORAGE_LOW_WARN) raisedState = 'warn'

  if (raisedState) {
    const pct = (freeRatio * 100).toFixed(1)
    emitNotification(
      s,
      'storageLow',
      raisedState,
      `Backup storage low: ${pct}% free`,
      event.timestamp
    )
  } else if (active && freeRatio >= STORAGE_LOW_CLEAR) {
    clearNotification(s, 'storageLow')
  }
  // freeRatio between WARN and CLEAR with no prior alarm → no-op (hysteresis dead-band).
}

// Not server-api's Notification: its state and method are enums, and the
// enum values exist only at run time in that package, a devDependency here.
interface NotificationValue {
  state: 'alert' | 'warn' | 'normal'
  method: 'visual'[]
  message: string
  timestamp: string
}

function emitNotification(
  s: DeltaEmitterState,
  key: NotificationKey,
  state: 'alert' | 'warn',
  message: string,
  timestamp: string
): void {
  const path = `${NOTIF_BASE}.${key}`
  const value: NotificationValue = { state, method: ['visual'], message, timestamp }
  s.app.handleMessage('signalk-backup', {
    context: `vessels.${s.app.selfId}` as never,
    updates: [
      {
        timestamp: timestamp as never,
        values: [
          {
            path: path as never,
            value
          }
        ]
      }
    ]
  })
  s.activeNotifications.add(key)
}

function clearNotification(s: DeltaEmitterState, key: NotificationKey): void {
  if (!s.activeNotifications.has(key)) return
  const path = `${NOTIF_BASE}.${key}`
  const now = new Date().toISOString()
  const value: NotificationValue = { state: 'normal', method: [], message: 'OK', timestamp: now }
  s.app.handleMessage('signalk-backup', {
    context: `vessels.${s.app.selfId}` as never,
    updates: [
      {
        timestamp: now as never,
        values: [
          {
            path: path as never,
            value
          }
        ]
      }
    ]
  })
  s.activeNotifications.delete(key)
}

function minTimestamp(next: { hourly: string; daily: string; weekly: string }): string {
  const candidates = [next.hourly, next.daily, next.weekly].filter((t): t is string => !!t)
  if (candidates.length === 0) return new Date().toISOString()
  candidates.sort((a, b) => Date.parse(a) - Date.parse(b))
  return candidates[0] ?? new Date().toISOString()
}

// Test-only helpers exposed so the vitest suite can drive the translator without an SSE server.
export const __test_only__ = {
  /** Inject a fresh state for tests; returns the test handle. */
  bootstrap(app: BackupServerAPI, cloudSyncOverdueDays = 7, now = Date.now()): DeltaEmitterState {
    return {
      app,
      baseUrl: 'http://test',
      config: { emitSignalKDeltas: true, cloudSyncOverdueDays },
      abortController: new AbortController(),
      metaEmitted: false,
      lastSuccessByTier: new Map(),
      activeNotifications: new Set(),
      reconnectTimer: null,
      cloudTimer: null,
      cloudWatchSince: now,
      cloudOverdueDays: null,
      reconnectDelayMs: 1_000,
      stopped: false
    }
  },
  handleEvent,
  evaluateCloudSync,
  STORAGE_LOW_WARN,
  STORAGE_LOW_ALERT,
  STORAGE_LOW_CLEAR
}
