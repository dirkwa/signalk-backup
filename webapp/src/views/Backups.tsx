import { useRef, useState } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Col,
  Form,
  FormGroup,
  Input,
  Label,
  Row,
  Spinner,
  Table
} from 'reactstrap'
import { api, formatBytes, formatDate, type BackupMetadata } from '../api'
import { useApi } from '../useApi'
import { BackupBrowser } from '../components/BackupBrowser'
import { ACTIVE_RESTORE_STATES, confirmRestore, RestoreBanner } from '../components/RestoreBanner'
import {
  ACTIVE_HOST_STATES,
  ACTIVE_PARTIAL_STATES,
  PartialRestoreBanner
} from '../components/PartialRestoreBanner'

export function Backups() {
  const list = useApi(() => api.listBackups(), { intervalMs: 30000 })
  // Restore status polled at 2s when active, 15s when idle. Two hooks so
  // the polling rate doesn't depend on render-time decisions.
  const restore = useApi(() => api.restoreStatus(), { intervalMs: 2000 })
  const restorePartial = useApi(() => api.restorePartialStatus(), { intervalMs: 2000 })
  // Plugin-side host-write restore (custom-path mode) has its own
  // state poller — it doesn't go through the backup-server's machine.
  const restorePartialHost = useApi(() => api.restorePartialHostStatus(), { intervalMs: 2000 })
  // Plugin status carries the container→host path mapping the partial-
  // restore banner uses to display the user-meaningful target path.
  // 60s is plenty; the mapping changes only on container restart.
  const pluginStatus = useApi(() => api.pluginStatus(), { intervalMs: 60000 })

  const [description, setDescription] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [browseBackup, setBrowseBackup] = useState<BackupMetadata | null>(null)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [uploadDescription, setUploadDescription] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)

  const onCreate = async (): Promise<void> => {
    setCreating(true)
    setCreateError(null)
    try {
      await api.createBackup(description.trim() || undefined)
      setDescription('')
      list.refresh()
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  const onUpload = async (): Promise<void> => {
    const file = fileInputRef.current?.files?.[0]
    if (!file) {
      setUploadError('Select a file first.')
      return
    }
    setUploading(true)
    setUploadError(null)
    try {
      await api.uploadBackup(file, uploadDescription.trim() || undefined)
      setUploadDescription('')
      if (fileInputRef.current) fileInputRef.current.value = ''
      list.refresh()
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err))
    } finally {
      setUploading(false)
    }
  }

  const onDelete = async (b: BackupMetadata): Promise<void> => {
    if (!window.confirm(`Delete backup ${b.id.slice(0, 12)} (${formatDate(b.createdAt)})?`)) {
      return
    }
    setDeletingId(b.id)
    try {
      await api.deleteBackup(b.id)
      list.refresh()
    } catch (err) {
      window.alert(`Delete failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDeletingId(null)
    }
  }

  const onRestore = async (b: BackupMetadata): Promise<void> => {
    if (!confirmRestore(b)) return
    setRestoringId(b.id)
    try {
      await api.startRestore(b.id)
      restore.refresh()
    } catch (err) {
      window.alert(`Restore failed to start: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setRestoringId(null)
    }
  }

  const onResetRestore = async (): Promise<void> => {
    try {
      await api.resetRestoreState()
      restore.refresh()
    } catch (err) {
      window.alert(`Reset failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const onResetRestorePartial = async (): Promise<void> => {
    try {
      await api.resetRestorePartialState()
      restorePartial.refresh()
    } catch (err) {
      window.alert(`Reset failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const onResetRestorePartialHost = async (): Promise<void> => {
    try {
      await api.resetRestorePartialHostState()
      restorePartialHost.refresh()
    } catch (err) {
      window.alert(`Reset failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const allBackups = list.data?.backups ?? []
  const restoreActive = restore.data ? ACTIVE_RESTORE_STATES.has(restore.data.state) : false
  const restorePartialActive = restorePartial.data
    ? ACTIVE_PARTIAL_STATES.has(restorePartial.data.state)
    : false
  const restorePartialHostActive = restorePartialHost.data
    ? ACTIVE_HOST_STATES.has(restorePartialHost.data.state)
    : false
  // Block ALL row actions while any restore (full, partial, or host) is
  // active. The polled status flags lag by one 2-s tick, so a fast click
  // could otherwise fire two restores or a delete during a kickoff.
  const actionsDisabled =
    restoreActive || restorePartialActive || restorePartialHostActive || restoringId !== null

  return (
    <>
      <h2 className="mb-3">Backups</h2>

      {restore.data && (
        <RestoreBanner status={restore.data} onReset={() => void onResetRestore()} />
      )}
      {restorePartial.data && (
        <PartialRestoreBanner
          status={restorePartial.data}
          pathMapping={pluginStatus.data?.pathMapping}
          onReset={() => void onResetRestorePartial()}
        />
      )}
      {restorePartialHost.data && (
        <PartialRestoreBanner
          status={restorePartialHost.data}
          title="Host restore"
          pathMapping={pluginStatus.data?.pathMapping}
          mapTargetPath={false}
          onReset={() => void onResetRestorePartialHost()}
        />
      )}

      <Row className="mb-3">
        <Col xs={12} md={6}>
          <Card>
            <CardHeader>
              <strong>Create new backup</strong>
            </CardHeader>
            <CardBody>
              <Form
                onSubmit={(e) => {
                  e.preventDefault()
                  void onCreate()
                }}
              >
                <FormGroup>
                  <Label for="backup-description">Description (optional)</Label>
                  <Input
                    id="backup-description"
                    value={description}
                    onChange={(e) => {
                      setDescription(e.target.value)
                    }}
                    placeholder="e.g. before plugin upgrade"
                    disabled={creating}
                  />
                </FormGroup>
                <Button color="primary" type="submit" disabled={creating}>
                  {creating ? (
                    <>
                      <Spinner size="sm" /> Creating…
                    </>
                  ) : (
                    'Create backup'
                  )}
                </Button>
                {createError && (
                  <Alert color="danger" className="mt-3 mb-0">
                    {createError}
                  </Alert>
                )}
              </Form>
            </CardBody>
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card>
            <CardHeader>
              <strong>Upload backup</strong>
            </CardHeader>
            <CardBody>
              <Form
                onSubmit={(e) => {
                  e.preventDefault()
                  void onUpload()
                }}
              >
                <FormGroup>
                  <Label for="backup-upload-file">Backup ZIP file</Label>
                  <Input
                    id="backup-upload-file"
                    type="file"
                    accept=".zip,application/zip"
                    innerRef={fileInputRef}
                    disabled={uploading}
                  />
                </FormGroup>
                <FormGroup>
                  <Label for="backup-upload-description">Description (optional)</Label>
                  <Input
                    id="backup-upload-description"
                    value={uploadDescription}
                    onChange={(e) => {
                      setUploadDescription(e.target.value)
                    }}
                    placeholder="e.g. recovered from external drive"
                    disabled={uploading}
                  />
                </FormGroup>
                <Button color="primary" type="submit" disabled={uploading}>
                  {uploading ? (
                    <>
                      <Spinner size="sm" /> Uploading…
                    </>
                  ) : (
                    'Upload'
                  )}
                </Button>
                {uploadError && (
                  <Alert color="danger" className="mt-3 mb-0">
                    {uploadError}
                  </Alert>
                )}
              </Form>
            </CardBody>
          </Card>
        </Col>
      </Row>

      <Card>
        <CardHeader className="d-flex justify-content-between align-items-center">
          <strong>All backups ({allBackups.length})</strong>
          <Button
            color="secondary"
            outline
            size="sm"
            onClick={list.refresh}
            disabled={list.loading}
          >
            Refresh
          </Button>
        </CardHeader>
        <CardBody className="p-0">
          {list.loading && !list.data ? (
            <div className="text-center py-3">
              <Spinner size="sm" />
            </div>
          ) : list.error ? (
            <Alert color="danger" className="m-3 mb-0">
              {list.error}
            </Alert>
          ) : allBackups.length === 0 ? (
            <p className="text-muted m-3 mb-0">
              No backups yet. Create one above, or wait for the scheduler.
            </p>
          ) : (
            <Table responsive striped className="mb-0">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Created</th>
                  <th>Size</th>
                  <th>Description</th>
                  <th>ID</th>
                  <th className="text-end">Actions</th>
                </tr>
              </thead>
              <tbody>
                {allBackups.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <Badge color="light" className="text-dark">
                        {b.type}
                      </Badge>
                    </td>
                    <td>{formatDate(b.createdAt)}</td>
                    <td>{formatBytes(b.size)}</td>
                    <td className="text-muted">{b.description ?? ''}</td>
                    <td>
                      <code className="small">{b.id.slice(0, 12)}</code>
                    </td>
                    <td className="text-end">
                      <a
                        href={api.downloadUrl(b.id)}
                        className="btn btn-outline-secondary btn-sm me-1"
                        download
                      >
                        Download
                      </a>
                      <Button
                        color="info"
                        outline
                        size="sm"
                        className="me-1"
                        onClick={() => {
                          setBrowseBackup(b)
                        }}
                      >
                        Browse…
                      </Button>
                      <Button
                        color="warning"
                        outline
                        size="sm"
                        className="me-1"
                        disabled={actionsDisabled}
                        onClick={() => void onRestore(b)}
                      >
                        {restoringId === b.id ? <Spinner size="sm" /> : 'Restore'}
                      </Button>
                      <Button
                        color="danger"
                        outline
                        size="sm"
                        disabled={actionsDisabled || deletingId === b.id}
                        onClick={() => void onDelete(b)}
                      >
                        {deletingId === b.id ? <Spinner size="sm" /> : 'Delete'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      {browseBackup && (
        <BackupBrowser
          backup={browseBackup}
          isOpen
          restoreLocked={actionsDisabled}
          pathMapping={pluginStatus.data?.pathMapping}
          onClose={() => {
            setBrowseBackup(null)
          }}
          onRestoreStarted={() => {
            // Refresh both pollers: the modal kicks off either flow
            // depending on targetMode (original→partial, custom→host),
            // and we don't know which here.
            restorePartial.refresh()
            restorePartialHost.refresh()
          }}
        />
      )}
    </>
  )
}
