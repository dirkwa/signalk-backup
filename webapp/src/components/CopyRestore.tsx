import { useEffect, useRef, useState } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Form,
  FormGroup,
  Input,
  Label,
  Spinner,
  Table
} from 'reactstrap'
import { api, ApiError, formatBytes, formatDate, type BackupMetadata } from '../api'
import { useApi } from '../useApi'
import { installLabel, sortInstalls, type CopyInstall } from './copy-installs'
import { ACTIVE_HOST_STATES, ACTIVE_PARTIAL_STATES } from './PartialRestoreBanner'
import { ACTIVE_RESTORE_STATES, confirmRestore, RestoreBanner } from './RestoreBanner'

/** Restores from the copy at the connected destination, also one that another server left there. */
export function CopyRestore() {
  const copy = useApi(() => api.copyStatus())
  const restore = useApi(() => api.restoreStatus(), { intervalMs: 2000 })
  const partial = useApi(() => api.restorePartialStatus(), { intervalMs: 2000 })
  const host = useApi(() => api.restorePartialHostStatus(), { intervalMs: 2000 })
  const [installs, setInstalls] = useState<CopyInstall[] | null>(null)
  const [folder, setFolder] = useState('')
  const [password, setPassword] = useState('')
  const [backups, setBackups] = useState<BackupMetadata[] | null>(null)
  const [busy, setBusy] = useState<'search' | 'open' | 'start' | null>(null)
  const [started, setStarted] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const openRef = useRef(false)

  const close = (): void => {
    if (!openRef.current) return
    openRef.current = false
    // The backup server closes a forgotten copy by itself.
    void api.copyClose().catch(() => undefined)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      close()
    }
  }, [])

  const run = async (step: 'search' | 'open' | 'start', work: () => Promise<void>) => {
    setBusy(step)
    setError(null)
    try {
      await work()
    } catch (err) {
      if (err instanceof ApiError && err.code === 'COPY_NOT_OPEN') {
        openRef.current = false
        setBackups(null)
        setError('The copy was closed in the meantime. Please open it again.')
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setBusy(null)
    }
  }

  const onSearch = (): Promise<void> =>
    run('search', async () => {
      const found = sortInstalls(await api.copyInstalls())
      setInstalls(found)
      setFolder(found[0]?.folder ?? '')
    })

  const onOpen = (): Promise<void> =>
    run('open', async () => {
      const { snapshots } = await api.copyOpen(folder, password || undefined)
      openRef.current = true
      if (!mountedRef.current) {
        close()
        return
      }
      setPassword('')
      setBackups(snapshots)
    })

  const onRestore = async (b: BackupMetadata): Promise<void> => {
    if (!confirmRestore(b)) return
    await run('start', async () => {
      await api.copyRestore(b.id)
      // From here on the backup server closes the copy, once it has read the backup.
      openRef.current = false
      setStarted(true)
      setBackups(null)
      setInstalls(null)
      restore.refresh()
    })
  }

  const onDismiss = (): Promise<void> =>
    run('start', async () => {
      await api.resetRestoreState()
      setStarted(false)
      restore.refresh()
    })

  const onChooseOther = (): void => {
    close()
    setBackups(null)
  }

  const restoring = restore.data !== null && ACTIVE_RESTORE_STATES.has(restore.data.state)
  const otherRestore =
    (partial.data !== null && ACTIVE_PARTIAL_STATES.has(partial.data.state)) ||
    (host.data !== null && ACTIVE_HOST_STATES.has(host.data.state))
  const locked = busy !== null || restoring || otherRestore

  return (
    <Card className="mb-3">
      <CardHeader>
        <strong>Restore from this destination</strong>
      </CardHeader>
      <CardBody>
        <p className="text-muted small mb-3">
          Bring back a backup from the copy at this destination, for example after a move to a new
          computer. The copy itself is not changed.
        </p>

        {copy.data && copy.data.copyOpen === undefined ? (
          <Alert color="warning" className="mb-0">
            This needs a newer backup server. Update it under Settings.
          </Alert>
        ) : (
          <>
            {restore.data && (started || restoring) && (
              <RestoreBanner status={restore.data} onReset={() => void onDismiss()} />
            )}

            {copy.error && (
              <Alert color="danger" className="d-flex justify-content-between align-items-center">
                {copy.error}
                <Button size="sm" color="danger" outline onClick={copy.refresh}>
                  Retry
                </Button>
              </Alert>
            )}

            {error && (
              <Alert
                color="danger"
                toggle={() => {
                  setError(null)
                }}
              >
                {error}
              </Alert>
            )}

            {backups === null && (
              <Button
                color={installs?.length ? 'secondary' : 'primary'}
                outline={!!installs?.length}
                disabled={locked || !copy.data}
                onClick={() => void onSearch()}
              >
                {busy === 'search' ? <Spinner size="sm" /> : 'Look for backups'}
              </Button>
            )}

            {installs?.length === 0 && (
              <p className="text-muted mt-3 mb-0">No backups found at this destination.</p>
            )}

            {backups === null && !!installs?.length && (
              <Form
                className="mt-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  void onOpen()
                }}
              >
                <FormGroup>
                  <Label for="copy-install">Server</Label>
                  <Input
                    id="copy-install"
                    type="select"
                    value={folder}
                    disabled={busy !== null}
                    onChange={(e) => {
                      setFolder(e.target.value)
                    }}
                  >
                    {installs.map((install) => (
                      <option key={install.folder} value={install.folder}>
                        {installLabel(install, formatDate)}
                      </option>
                    ))}
                  </Input>
                </FormGroup>
                <FormGroup>
                  <Label for="copy-password">Backup password</Label>
                  <Input
                    id="copy-password"
                    type="password"
                    autoComplete="off"
                    value={password}
                    disabled={busy !== null}
                    onChange={(e) => {
                      setPassword(e.target.value)
                    }}
                  />
                  <small className="text-muted">
                    The one set on that server. Leave it empty if none was set there.
                  </small>
                </FormGroup>
                <Button color="primary" type="submit" disabled={locked}>
                  {busy === 'open' ? (
                    <>
                      <Spinner size="sm" /> Opening the copy…
                    </>
                  ) : (
                    'Show backups'
                  )}
                </Button>
                {busy === 'open' && (
                  <small className="text-muted ms-2">
                    This can take a few minutes with Google Drive.
                  </small>
                )}
              </Form>
            )}

            {backups !== null && (
              <>
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <strong>Backups in the copy ({backups.length})</strong>
                  <Button
                    color="secondary"
                    outline
                    size="sm"
                    disabled={busy !== null}
                    onClick={onChooseOther}
                  >
                    Back
                  </Button>
                </div>
                <div style={{ maxHeight: '24rem', overflowY: 'auto' }}>
                  <Table striped className="mb-0">
                    <thead>
                      <tr>
                        <th>Type</th>
                        <th>Created</th>
                        <th>Size</th>
                        <th>Description</th>
                        <th className="text-end">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {backups.map((b) => (
                        <tr key={b.id}>
                          <td>
                            <Badge color="light" className="text-dark">
                              {b.type}
                            </Badge>
                          </td>
                          <td>{formatDate(b.createdAt)}</td>
                          <td>{formatBytes(b.size)}</td>
                          <td className="text-muted">{b.description ?? ''}</td>
                          <td className="text-end">
                            <Button
                              color="warning"
                              outline
                              size="sm"
                              disabled={locked}
                              onClick={() => void onRestore(b)}
                            >
                              Restore
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                </div>
              </>
            )}
          </>
        )}
      </CardBody>
    </Card>
  )
}
