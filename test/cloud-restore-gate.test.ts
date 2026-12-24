import { afterEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import createPlugin from '../src/index.js'
import { isHostRestoreRunning } from '../src/restore-host-write.js'
import type { BackupServerAPI } from '../src/types.js'

vi.mock('../src/restore-host-write.js', () => ({
  isHostRestoreRunning: vi.fn(() => false),
  registerHostRestoreRoutes: vi.fn()
}))

function pluginRoutes(): express.Express {
  const app = {
    debug: vi.fn(),
    error: vi.fn(),
    setPluginStatus: vi.fn(),
    setPluginError: vi.fn(),
    getDataDirPath: () => '/nonexistent'
  }
  const plugin = createPlugin(app as unknown as BackupServerAPI)
  const routes = express()
  plugin.registerWithRouter?.(routes)
  return routes
}

afterEach(() => {
  vi.mocked(isHostRestoreRunning).mockReturnValue(false)
})

describe('restore from the copy', () => {
  it('is refused while the plugin itself restores files', async () => {
    vi.mocked(isHostRestoreRunning).mockReturnValue(true)
    const res = await request(pluginRoutes())
      .post('/api/cloud/restore/start')
      .send({ snapshotId: 's1' })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: { code: 'RESTORE_IN_PROGRESS' } })
  })

  it('is passed on to the backup server otherwise', async () => {
    // Not started, so the proxy has no backup server yet and says so itself.
    const res = await request(pluginRoutes())
      .post('/api/cloud/restore/start')
      .send({ snapshotId: 's1' })
    expect(res.status).toBe(503)
  })
})
