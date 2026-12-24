import { useEffect, useMemo, useRef, useState } from 'react'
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
import { api, formatBytes, type CacheCandidate } from '../api'
import { useApi } from '../useApi'

function ContainerCard() {
  // Poll while the container is coming back after an apply; the check reports
  // 'unknown' until it is running again, so a single refresh lands too early.
  const [settling, setSettling] = useState(false)
  const update = useApi(() => api.checkUpdate(), { intervalMs: settling ? 5000 : 0 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [applied, setApplied] = useState<string | null>(null)

  const onApply = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setApplied(null)
    try {
      // No tag: the plugin re-resolves its configured imageTag, so "latest"
      // and "auto" both land on the newest image without the UI guessing.
      const { tag } = await api.applyUpdate()
      setApplied(tag)
      setSettling(true)
      update.refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const d = update.data

  useEffect(() => {
    if (settling && d && d.reason !== 'unknown') setSettling(false)
  }, [settling, d])

  return (
    <Card className="mb-3">
      <CardHeader>
        <strong>Backup server container</strong>
      </CardHeader>
      <CardBody>
        {update.loading && !d ? (
          <Spinner size="sm" />
        ) : update.error ? (
          <Alert color="danger" className="mb-0">
            {update.error}
          </Alert>
        ) : d ? (
          <>
            <dl className="row mb-2">
              <dt className="col-sm-4">Running</dt>
              <dd className="col-sm-8">
                <code>{d.currentVersion ?? d.runningTag}</code>{' '}
                {d.updateAvailable ? (
                  <Badge color="warning">update available</Badge>
                ) : d.reason === 'up-to-date' ? (
                  <Badge color="success">up to date</Badge>
                ) : (
                  // 'unknown' (container not running) and 'error' both report
                  // updateAvailable: false — a green "up to date" there would
                  // claim a check succeeded when it never ran.
                  <Badge color="secondary">not checked</Badge>
                )}
              </dd>
              {d.latestVersion && (
                <>
                  <dt className="col-sm-4">Latest</dt>
                  <dd className="col-sm-8">
                    <code>{d.latestVersion}</code>
                  </dd>
                </>
              )}
            </dl>
            {d.reason === 'offline' && (
              <p className="text-muted small mb-2">Offline — showing the last successful check.</p>
            )}
            {d.reason === 'unknown' && !d.error && (
              <p className="text-muted small mb-2">
                No update check yet — the container is not running.
              </p>
            )}
            {d.error && <p className="text-muted small mb-2">Last check failed: {d.error}</p>}
            {d.updateAvailable && (
              <>
                <p className="text-muted small mb-2">
                  Applying restarts the backup server. Backups in progress will be interrupted.
                </p>
                <Button color="primary" disabled={busy} onClick={() => void onApply()}>
                  {busy ? <Spinner size="sm" /> : 'Apply update'}
                </Button>
              </>
            )}
            {applied && (
              <Alert color="success" className="mt-2 mb-0">
                Updated to {applied}. The container is restarting.
              </Alert>
            )}
            {error && (
              <Alert color="danger" className="mt-2 mb-0">
                {error}
              </Alert>
            )}
          </>
        ) : null}
      </CardBody>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Scheduler card
// ---------------------------------------------------------------------------
function SchedulerCard() {
  const status = useApi(() => api.scheduler(), { intervalMs: 15000 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onToggle = async (enabling: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      if (enabling) {
        await api.schedulerStart()
      } else {
        await api.schedulerStop()
      }
      status.refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="mb-3">
      <CardHeader>
        <strong>Scheduler</strong>
      </CardHeader>
      <CardBody>
        {status.loading && !status.data ? (
          <Spinner size="sm" />
        ) : status.error ? (
          <Alert color="danger" className="mb-0">
            {status.error}
          </Alert>
        ) : status.data ? (
          <>
            <div className="mb-2">
              <Badge color={status.data.enabled ? 'success' : 'secondary'}>
                {status.data.enabled ? 'Running' : 'Stopped'}
              </Badge>
            </div>
            <p className="text-muted small mb-3">
              When running, the backup-server creates hourly, daily, and weekly snapshots
              automatically per its retention policy. Manual backups still work either way.
            </p>
            {status.data.enabled ? (
              <Button color="warning" outline disabled={busy} onClick={() => void onToggle(false)}>
                {busy ? <Spinner size="sm" /> : 'Stop scheduler'}
              </Button>
            ) : (
              <Button color="primary" disabled={busy} onClick={() => void onToggle(true)}>
                {busy ? <Spinner size="sm" /> : 'Start scheduler'}
              </Button>
            )}
            {error && (
              <Alert color="danger" className="mt-2 mb-0">
                {error}
              </Alert>
            )}
          </>
        ) : null}
      </CardBody>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Exclusions card
// ---------------------------------------------------------------------------
//
// The server returns three things:
//   - GET /exclusions         { exclusions: string[] }  — user-editable patterns
//   - GET /data-dirs          [{ name, size, excluded, type }]
//   - GET /plugin-data-dirs   [{ name, size, excluded, lockedExcluded, lockReason }]
// The data-dirs and plugin-data-dirs `excluded` booleans are computed on
// the server from the patterns above plus locked rules. We let the user
// toggle each dir; on Save we compute a new patterns list:
//   - keep raw patterns the user didn't touch (we can't introspect them
//     so just round-trip them)
//   - per-dir: emit "<name>/" when the user wants it excluded
// Locked plugin dirs are non-editable (the server enforces them anyway).
interface Row {
  name: string
  size: number
  excluded: boolean
  locked?: boolean
  lockReason?: string
}

function RowsTable(props: {
  rows: Row[]
  isExcluded: (name: string, defaultExcluded: boolean) => boolean
  toggle: (name: string, currentEffective: boolean, serverDefault: boolean) => void
  stripPrefix?: string
  showNote?: boolean
}) {
  const { rows, isExcluded, toggle, stripPrefix, showNote } = props
  if (rows.length === 0) return null
  return (
    <Table responsive striped size="sm" className="mb-2">
      <thead>
        <tr>
          <th style={{ width: '4em' }}>Include</th>
          <th>Directory</th>
          <th style={{ width: '7em' }}>Size</th>
          {showNote && <th>Note</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((d) => {
          const excluded = isExcluded(d.name, d.excluded)
          const displayName =
            stripPrefix && d.name.startsWith(stripPrefix)
              ? d.name.slice(stripPrefix.length)
              : d.name
          return (
            <tr key={d.name}>
              <td>
                <Input
                  type="checkbox"
                  checked={!excluded}
                  disabled={d.locked}
                  onChange={() => {
                    toggle(d.name, excluded, d.excluded)
                  }}
                  aria-label={`Include ${d.name}`}
                />
              </td>
              <td>
                <code className="small">{displayName}</code>
              </td>
              <td>{formatBytes(d.size)}</td>
              {showNote && (
                <td className="text-muted small" title={d.lockReason ?? ''}>
                  {d.lockReason ? `🔒 ${d.lockReason}` : ''}
                </td>
              )}
            </tr>
          )
        })}
      </tbody>
    </Table>
  )
}

// Directories mostly in files modified in the last day, as the server found them. Exclude
// queues the pattern; Save sends it with the rest of the list.
function CacheSuggestions(props: {
  candidates: CacheCandidate[]
  queued: string[]
  setQueued: (next: string[]) => void
}) {
  const { candidates, queued, setQueued } = props
  if (candidates.length === 0) return null
  return (
    <Alert color="warning" className="mb-3">
      <strong>Likely caches</strong>
      <p className="small mb-2">
        Most of what these directories hold is in files changed in the last 24 hours. If the plugin
        downloads or rebuilds them, each hourly backup stores a new copy, which costs backup space
        and cloud upload for nothing. A growing log or database can show up here too, so exclude
        only what you would not need restored.
      </p>
      <Table responsive size="sm" className="mb-0">
        <thead>
          <tr>
            <th>Directory</th>
            <th style={{ width: '7em' }}>Size</th>
            <th style={{ width: '9em' }}>Changed in 24 h</th>
            <th className="text-end" style={{ width: '7em' }}>
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          {candidates.map((c) => {
            const isQueued = queued.includes(c.path)
            return (
              <tr key={c.path}>
                <td>
                  <code className="small">{c.path.replace(/^plugin-config-data\//, '')}</code>
                </td>
                <td>{formatBytes(c.size)}</td>
                <td>{formatBytes(c.recentBytes)}</td>
                <td className="text-end">
                  <Button
                    size="sm"
                    color={isQueued ? 'secondary' : 'warning'}
                    outline={isQueued}
                    onClick={() => {
                      setQueued(isQueued ? queued.filter((p) => p !== c.path) : [...queued, c.path])
                    }}
                  >
                    {isQueued ? 'Undo' : 'Exclude'}
                  </Button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </Table>
    </Alert>
  )
}

function ExclusionsCard() {
  const dirs = useApi(() => api.dataDirs())
  const pluginDirs = useApi(() => api.pluginDataDirs())
  const exclusions = useApi(() => api.exclusions())
  const candidates = useApi(() => api.cacheCandidates())

  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const [queued, setQueued] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  // Reset overrides whenever the server-side state changes (post-save reload,
  // or another client edited it).
  useEffect(() => {
    setOverrides({})
    setQueued([])
  }, [exclusions.data, dirs.data, pluginDirs.data])

  // Three sections in the card. plugin-config-data is rendered as a
  // section header (no checkbox, no size) — its children appear in
  // sections 2 and 3 below it, split by whether the server has them
  // locked. The full server-returned set (incl. plugin-config-data
  // itself) is still used by onSave's raw-pattern filter so a
  // user-supplied "plugin-config-data/" pattern set out-of-band
  // doesn't get dropped on save.
  const topLevelDirs: Row[] = useMemo(
    () =>
      (dirs.data ?? [])
        .filter((d) => d.name !== 'plugin-config-data')
        .map((d) => ({ name: d.name, size: d.size, excluded: d.excluded })),
    [dirs.data]
  )
  const editablePluginDirs: Row[] = useMemo(
    () =>
      (pluginDirs.data ?? [])
        .filter((p) => !p.lockedExcluded)
        .map((p) => ({
          name: `plugin-config-data/${p.name}/`,
          size: p.size,
          excluded: p.excluded
        })),
    [pluginDirs.data]
  )
  const lockedPluginDirs: Row[] = useMemo(
    () =>
      (pluginDirs.data ?? [])
        .filter((p) => p.lockedExcluded === true)
        .map((p) => ({
          name: `plugin-config-data/${p.name}/`,
          size: p.size,
          excluded: p.excluded,
          locked: true,
          lockReason: p.lockReason
        })),
    [pluginDirs.data]
  )

  const isExcluded = (name: string, defaultExcluded: boolean): boolean =>
    overrides[name] ?? defaultExcluded

  // Toggle the dir's effective excluded state. If the new value matches
  // the server default, drop the override key entirely — otherwise Save
  // would stay enabled with no real diff to send.
  const toggle = (name: string, currentEffective: boolean, serverDefault: boolean): void => {
    const next = !currentEffective
    setOverrides((prev) => {
      if (next === serverDefault) {
        if (!(name in prev)) return prev
        return Object.fromEntries(Object.entries(prev).filter(([k]) => k !== name))
      }
      if (prev[name] === next) return prev
      return { ...prev, [name]: next }
    })
  }

  const onSave = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      // Build the new patterns: raw patterns the user couldn't edit
      // (anything that doesn't match a dir name or plugin path) +
      // <name> patterns for dirs the user wants excluded.
      const dirNames = new Set<string>()
      for (const d of dirs.data ?? []) dirNames.add(d.name + '/')
      for (const p of pluginDirs.data ?? []) dirNames.add(`plugin-config-data/${p.name}/`)

      const previousRawPatterns = (exclusions.data?.exclusions ?? []).filter(
        (p) => !dirNames.has(p)
      )

      const dirPatterns: string[] = []
      for (const d of dirs.data ?? []) {
        if (isExcluded(d.name, d.excluded)) dirPatterns.push(d.name + '/')
      }
      for (const p of pluginDirs.data ?? []) {
        const fullName = `plugin-config-data/${p.name}/`
        if (isExcluded(fullName, p.excluded)) dirPatterns.push(fullName)
      }

      const next = [
        ...previousRawPatterns,
        ...queued.filter((p) => !previousRawPatterns.includes(p)),
        ...dirPatterns
      ]
      await api.setExclusions(next)
      exclusions.refresh()
      dirs.refresh()
      pluginDirs.refresh()
      candidates.refresh()
      setSavedAt(Date.now())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const dirty = Object.keys(overrides).length > 0 || queued.length > 0

  return (
    <Card className="mb-3">
      <CardHeader>
        <strong>Backup exclusions</strong>
      </CardHeader>
      <CardBody>
        {dirs.loading || pluginDirs.loading || exclusions.loading ? (
          <Spinner size="sm" />
        ) : dirs.error || pluginDirs.error || exclusions.error ? (
          <Alert color="danger" className="mb-0">
            {dirs.error ?? pluginDirs.error ?? exclusions.error}
          </Alert>
        ) : (
          <>
            <p className="text-muted small mb-3">
              Uncheck a directory to exclude it from backups. Some plugin directories are
              locked-excluded by the server (live database state, our own kopia repo); see the note
              next to each. Saving applies from the next backup; existing backups keep what they
              hold.
            </p>

            <CacheSuggestions
              candidates={candidates.data ?? []}
              queued={queued}
              setQueued={setQueued}
            />

            <h6 className="mb-2">Top-level directories</h6>
            <RowsTable rows={topLevelDirs} isExcluded={isExcluded} toggle={toggle} />

            <h6 className="mt-4 mb-1">
              Plugin data <code className="small text-muted">plugin-config-data/</code>
            </h6>
            <p className="text-muted small mb-2">
              Per-plugin state under your SignalK config root.
            </p>

            {editablePluginDirs.length > 0 && (
              <>
                <div className="small text-muted fw-bold mb-1">Editable</div>
                <RowsTable
                  rows={editablePluginDirs}
                  isExcluded={isExcluded}
                  toggle={toggle}
                  stripPrefix="plugin-config-data/"
                />
              </>
            )}

            {lockedPluginDirs.length > 0 && (
              <>
                <div className="small text-muted fw-bold mt-3 mb-1">Always excluded</div>
                <RowsTable
                  rows={lockedPluginDirs}
                  isExcluded={isExcluded}
                  toggle={toggle}
                  stripPrefix="plugin-config-data/"
                  showNote
                />
              </>
            )}

            <div className="d-flex align-items-center gap-2">
              <Button color="primary" disabled={!dirty || saving} onClick={() => void onSave()}>
                {saving ? <Spinner size="sm" /> : 'Save'}
              </Button>
              {dirty && (
                <Button
                  color="secondary"
                  outline
                  disabled={saving}
                  onClick={() => {
                    setOverrides({})
                    setQueued([])
                  }}
                >
                  Discard changes
                </Button>
              )}
              {savedAt && !dirty && <small className="text-success">Saved.</small>}
            </div>

            {error && (
              <Alert color="danger" className="mt-2 mb-0">
                {error}
              </Alert>
            )}
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Encryption password card
// ---------------------------------------------------------------------------
function PasswordCard() {
  const status = useApi(() => api.passwordStatus(), { intervalMs: 0 })
  const [editing, setEditing] = useState(false)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  // Default masked — user opts in by clicking Show. Shoulder-surfing
  // protection only matters for custom passwords; the default kopia
  // password is publicly known anyway.
  const [revealed, setRevealed] = useState(false)
  const [copied, setCopied] = useState(false)

  const onCopy = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => {
        setCopied(false)
      }, 1500)
    } catch {
      // Clipboard API can be blocked (non-HTTPS, permissions); fall
      // back silently — the user can still see + select-to-copy.
    }
  }

  const onSave = async (): Promise<void> => {
    setError(null)
    setSuccess(null)
    if (password.length < 8) {
      setError('Password must be at least 8 characters.')
      return
    }
    if (password !== confirm) {
      setError("Passwords don't match.")
      return
    }
    setSaving(true)
    try {
      await api.setPassword(password)
      setEditing(false)
      setPassword('')
      setConfirm('')
      status.refresh()
      setSuccess('Password updated.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const onReset = async (): Promise<void> => {
    setResetting(true)
    setError(null)
    try {
      await api.resetPassword()
      setConfirmReset(false)
      status.refresh()
      setSuccess('Password reset to default.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setResetting(false)
    }
  }

  const hasCustom = status.data?.hasCustomPassword ?? false

  return (
    <Card>
      <CardHeader>
        <strong>Encryption password</strong>
      </CardHeader>
      <CardBody>
        <p className="text-muted small mb-3">
          The kopia repository is encrypted at rest with this password. The default is publicly
          known; set a custom one if your backup destination (cloud sync, external drive) is
          accessible to anyone besides you.{' '}
          <strong>Forgetting your custom password makes existing backups unreadable.</strong>
        </p>

        {status.loading && !status.data ? (
          <Spinner size="sm" />
        ) : status.error ? (
          <Alert color="danger" className="mb-0">
            {status.error}
          </Alert>
        ) : (
          <>
            <div className="mb-3">
              <Badge color={hasCustom ? 'success' : 'warning'}>
                {hasCustom ? 'Custom password set' : 'Default password (publicly known)'}
              </Badge>
            </div>

            {!editing && status.data?.password
              ? (() => {
                  const pw = status.data.password
                  return (
                    <FormGroup>
                      <Label for="current-password">Current password</Label>
                      <div className="d-flex gap-2 align-items-center">
                        <Input
                          id="current-password"
                          type={revealed ? 'text' : 'password'}
                          value={pw}
                          readOnly
                          style={{ fontFamily: 'monospace', maxWidth: '24rem' }}
                        />
                        <Button
                          size="sm"
                          color="secondary"
                          outline
                          onClick={() => {
                            setRevealed((v) => !v)
                          }}
                          aria-label={revealed ? 'Hide password' : 'Show password'}
                        >
                          {revealed ? 'Hide' : 'Show'}
                        </Button>
                        <Button
                          size="sm"
                          color="secondary"
                          outline
                          onClick={() => {
                            void onCopy(pw)
                          }}
                        >
                          {copied ? 'Copied!' : 'Copy'}
                        </Button>
                      </div>
                    </FormGroup>
                  )
                })()
              : null}

            {editing ? (
              <Form
                onSubmit={(e) => {
                  e.preventDefault()
                  void onSave()
                }}
              >
                <FormGroup>
                  <Label for="new-password">New password</Label>
                  <Input
                    id="new-password"
                    type="password"
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value)
                    }}
                    minLength={8}
                    required
                    disabled={saving}
                    autoComplete="new-password"
                  />
                </FormGroup>
                <FormGroup>
                  <Label for="confirm-password">Confirm password</Label>
                  <Input
                    id="confirm-password"
                    type="password"
                    value={confirm}
                    onChange={(e) => {
                      setConfirm(e.target.value)
                    }}
                    minLength={8}
                    required
                    disabled={saving}
                    autoComplete="new-password"
                  />
                </FormGroup>
                <div className="d-flex gap-2">
                  <Button color="primary" type="submit" disabled={saving}>
                    {saving ? <Spinner size="sm" /> : 'Save'}
                  </Button>
                  <Button
                    color="secondary"
                    outline
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setEditing(false)
                      setPassword('')
                      setConfirm('')
                      setError(null)
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </Form>
            ) : (
              <div className="d-flex flex-wrap gap-2 align-items-center">
                <Button
                  color="primary"
                  onClick={() => {
                    setEditing(true)
                    setError(null)
                    setSuccess(null)
                  }}
                >
                  {hasCustom ? 'Change password' : 'Set custom password'}
                </Button>
                {hasCustom &&
                  (confirmReset ? (
                    <>
                      <span>Reset to default?</span>
                      <Button
                        color="warning"
                        size="sm"
                        disabled={resetting}
                        onClick={() => void onReset()}
                      >
                        {resetting ? <Spinner size="sm" /> : 'Reset'}
                      </Button>
                      <Button
                        color="secondary"
                        outline
                        size="sm"
                        disabled={resetting}
                        onClick={() => {
                          setConfirmReset(false)
                        }}
                      >
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button
                      color="warning"
                      outline
                      onClick={() => {
                        setConfirmReset(true)
                      }}
                    >
                      Reset to default
                    </Button>
                  ))}
              </div>
            )}

            {error && (
              <Alert color="danger" className="mt-3 mb-0">
                {error}
              </Alert>
            )}
            {success && (
              <Alert
                color="success"
                className="mt-3 mb-0"
                toggle={() => {
                  setSuccess(null)
                }}
              >
                {success}
              </Alert>
            )}
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Database export card
// ---------------------------------------------------------------------------
//
// QuestDB lives in the signalk-questdb container's data dir and is
// excluded from the filesystem-level snapshot (its WAL would tear in
// flight). Instead the plugin periodically writes a Parquet export of
// each table to a side-by-side directory inside the SignalK config
// root; the next backup-server snapshot then captures those files.
// Toggle here whether the exporter runs, and how often.
function DbExportCard() {
  const cfg = useApi(() => api.dbExportConfig(), { intervalMs: 60_000 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  // Local mirror of the interval so the input can be edited freely
  // without thrashing the server. Synced from server when cfg.data
  // changes (e.g. after a successful save).
  const [intervalDraft, setIntervalDraft] = useState<string>('')
  useEffect(() => {
    if (cfg.data) setIntervalDraft(String(cfg.data.intervalMinutes))
  }, [cfg.data])

  const onToggleQuestdb = async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      await api.dbExportConfigSet({ questdb: next })
      cfg.refresh()
      setSuccess(next ? 'QuestDB export enabled' : 'QuestDB export disabled')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const onToggleGrafana = async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      await api.dbExportConfigSet({ grafana: next })
      cfg.refresh()
      setSuccess(next ? 'Grafana export enabled' : 'Grafana export disabled')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const onToggleSignalkDatabase = async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      await api.dbExportConfigSet({ signalkDatabase: next })
      cfg.refresh()
      setSuccess(next ? 'SignalK Database export enabled' : 'SignalK Database export disabled')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const onToggleOtherPlugins = async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      await api.dbExportConfigSet({ otherPlugins: next })
      cfg.refresh()
      setSuccess(next ? 'Export of other plugins enabled' : 'Export of other plugins disabled')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const onSaveInterval = async (): Promise<void> => {
    const parsed = parseInt(intervalDraft, 10)
    if (!Number.isFinite(parsed) || parsed < 5 || parsed > 1440) {
      setError('Interval must be between 5 and 1440 minutes.')
      return
    }
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      await api.dbExportConfigSet({ intervalMinutes: parsed })
      cfg.refresh()
      setSuccess(`Export interval set to ${parsed} minutes`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const data = cfg.data
  const intervalChanged = data ? String(data.intervalMinutes) !== intervalDraft : false

  return (
    <Card className="mb-3">
      <CardHeader>
        <strong>Database export</strong>
      </CardHeader>
      <CardBody>
        {cfg.loading && !data ? (
          <Spinner size="sm" />
        ) : cfg.error ? (
          <Alert color="danger" className="mb-0">
            {cfg.error}
          </Alert>
        ) : data ? (
          <>
            <p className="text-muted small mb-3">
              When enabled, the plugin periodically exports database tables to Parquet files inside
              the SignalK config root. The next backup-server snapshot then captures them as part of
              the regular backup. Filesystem-level database files (WAL etc.) are still excluded.
            </p>

            <FormGroup switch className="mb-3">
              <Input
                id="db-export-questdb"
                type="switch"
                role="switch"
                checked={data.questdb}
                disabled={busy}
                onChange={(e) => void onToggleQuestdb(e.target.checked)}
              />
              <Label for="db-export-questdb" check>
                Export QuestDB tables to backup
              </Label>
            </FormGroup>

            <FormGroup switch className="mb-3">
              <Input
                id="db-export-grafana"
                type="switch"
                role="switch"
                checked={data.grafana}
                disabled={busy}
                onChange={(e) => void onToggleGrafana(e.target.checked)}
              />
              <Label for="db-export-grafana" check>
                Export Grafana dashboards, provisioning, and SQLite checkpoint
              </Label>
            </FormGroup>

            <FormGroup switch className="mb-3">
              <Input
                id="db-export-signalk-database"
                type="switch"
                role="switch"
                checked={data.signalkDatabase}
                disabled={busy}
                onChange={(e) => void onToggleSignalkDatabase(e.target.checked)}
              />
              <Label for="db-export-signalk-database" check>
                Export SignalK Database plugin DBs (VACUUM INTO per plugin)
              </Label>
            </FormGroup>

            <FormGroup switch className="mb-3">
              <Input
                id="db-export-other-plugins"
                type="switch"
                role="switch"
                checked={data.otherPlugins}
                disabled={busy}
                onChange={(e) => void onToggleOtherPlugins(e.target.checked)}
              />
              <Label for="db-export-other-plugins" check>
                Export other plugins that offer their data for backup (e.g. Tracks)
              </Label>
            </FormGroup>

            <FormGroup>
              <Label for="db-export-interval">Export interval (minutes)</Label>
              <div className="d-flex gap-2">
                <Input
                  id="db-export-interval"
                  type="number"
                  min={5}
                  max={1440}
                  step={5}
                  value={intervalDraft}
                  disabled={busy}
                  onChange={(e) => {
                    setIntervalDraft(e.target.value)
                  }}
                  style={{ maxWidth: '12em' }}
                />
                <Button
                  color="primary"
                  disabled={busy || !intervalChanged}
                  onClick={() => void onSaveInterval()}
                >
                  {busy ? <Spinner size="sm" /> : 'Save'}
                </Button>
              </div>
              <small className="text-muted">
                Default 60. Lower values keep DB data fresher in backups but write more often.
                Effective freshness is bounded by max(this interval, the snapshot interval).
              </small>
            </FormGroup>

            {error && (
              <Alert color="danger" className="mt-2 mb-0">
                {error}
              </Alert>
            )}
            {success && (
              <Alert color="success" className="mt-2 mb-0">
                {success}
              </Alert>
            )}
          </>
        ) : null}
      </CardBody>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Retention card
// ---------------------------------------------------------------------------
//
// Controls how many of each scheduled-backup tier kopia keeps. Manual
// backups are deliberately absent — never auto-pruned, because the
// user explicitly created them. The server-side enforcement runs after
// every successful scheduled backup; lowering a number takes effect
// at the next scheduled run, not retroactively.
function RetentionCard() {
  const cfg = useApi(() => api.retention(), { intervalMs: 60_000 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  // Local mirror so each input edits freely without thrashing the server.
  type RetentionDraft = { hourly: string; daily: string; weekly: string; startup: string }
  const [draft, setDraft] = useState<RetentionDraft>({
    hourly: '',
    daily: '',
    weekly: '',
    startup: ''
  })

  // Snapshot of the canonical server values the draft was last synced
  // from. Lets the poll effect tell "user has unsaved edits" (draft
  // diverges from snapshot) from "user hasn't touched the form since
  // last sync" (draft equals snapshot).
  const [serverSnapshot, setServerSnapshot] = useState<RetentionDraft>({
    hourly: '',
    daily: '',
    weekly: '',
    startup: ''
  })

  // Refs mirror the latest state so the poll effect (deps: [cfg.data])
  // reads current values, not the stale closure from the render where
  // the effect was wired up. Without these, the comparison below would
  // be against whatever draft/snapshot existed at the previous effect
  // run, not the latest user edits.
  const draftRef = useRef(draft)
  const snapshotRef = useRef(serverSnapshot)
  useEffect(() => {
    draftRef.current = draft
  }, [draft])
  useEffect(() => {
    snapshotRef.current = serverSnapshot
  }, [serverSnapshot])

  useEffect(() => {
    if (!cfg.data) return
    const canonical: RetentionDraft = {
      hourly: String(cfg.data.hourly),
      daily: String(cfg.data.daily),
      weekly: String(cfg.data.weekly),
      startup: String(cfg.data.startup)
    }
    const currentDraft = draftRef.current
    const currentSnapshot = snapshotRef.current
    // Skip sync when the user has unsaved edits — preserve their input.
    // First-load drafts are all '' === serverSnapshot's '' so the
    // empty-string check covers it.
    const draftIsClean =
      currentDraft.hourly === currentSnapshot.hourly &&
      currentDraft.daily === currentSnapshot.daily &&
      currentDraft.weekly === currentSnapshot.weekly &&
      currentDraft.startup === currentSnapshot.startup
    if (draftIsClean) {
      setDraft(canonical)
    }
    setServerSnapshot(canonical)
  }, [cfg.data])

  const onSave = async (): Promise<void> => {
    // Clear previous feedback up front — otherwise a prior success
    // alert sticks around even if this attempt fails validation.
    setError(null)
    setSuccess(null)

    // Strict integer parse — parseInt would silently accept "1.9" → 1
    // or "12abc" → 12, both wrong here. Match digits-only first, then
    // bounds-check the result.
    const INT_RE = /^\d+$/
    const fields = ['hourly', 'daily', 'weekly', 'startup'] as const
    const parsed = {} as Record<(typeof fields)[number], number>
    for (const k of fields) {
      const raw = draft[k].trim()
      if (!INT_RE.test(raw)) {
        setError(`${k} must be a whole number between 1 and 365`)
        return
      }
      const v = Number(raw)
      if (v < 1 || v > 365) {
        setError(`${k} must be a whole number between 1 and 365`)
        return
      }
      parsed[k] = v
    }
    setBusy(true)
    try {
      await api.setRetention(parsed)
      cfg.refresh()
      setSuccess('Retention policy saved')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const dirty =
    cfg.data !== null &&
    (String(cfg.data.hourly) !== draft.hourly ||
      String(cfg.data.daily) !== draft.daily ||
      String(cfg.data.weekly) !== draft.weekly ||
      String(cfg.data.startup) !== draft.startup)

  const tiers: { key: 'hourly' | 'daily' | 'weekly' | 'startup'; label: string; help: string }[] = [
    { key: 'hourly', label: 'Hourly', help: '24 = one full day at 1-per-hour' },
    { key: 'daily', label: 'Daily', help: '7 = one full week at 1-per-day' },
    { key: 'weekly', label: 'Weekly', help: '4 = roughly one month' },
    { key: 'startup', label: 'On startup', help: 'Created when SignalK boots after >24h offline' }
  ]

  return (
    <Card className="mb-3">
      <CardHeader>
        <strong>Retention</strong>
      </CardHeader>
      <CardBody>
        {cfg.loading && !cfg.data ? (
          <Spinner size="sm" />
        ) : cfg.error ? (
          <Alert color="danger" className="mb-0">
            {cfg.error}
          </Alert>
        ) : cfg.data ? (
          <>
            <p className="text-muted small mb-3">
              How many backups of each scheduled tier to keep. Older ones get pruned after the next
              scheduled backup. Manual backups are never auto-pruned.
            </p>

            <Form
              onSubmit={(e) => {
                e.preventDefault()
                void onSave()
              }}
            >
              {tiers.map((t) => (
                <FormGroup key={t.key} className="mb-2">
                  <Label for={`retention-${t.key}`}>{t.label}</Label>
                  <div className="d-flex gap-2 align-items-center">
                    <Input
                      id={`retention-${t.key}`}
                      type="number"
                      min={1}
                      max={365}
                      step={1}
                      value={draft[t.key]}
                      disabled={busy}
                      onChange={(e) => {
                        setDraft((d) => ({ ...d, [t.key]: e.target.value }))
                      }}
                      style={{ maxWidth: '8em' }}
                    />
                    <small className="text-muted">{t.help}</small>
                  </div>
                </FormGroup>
              ))}

              <Button color="primary" type="submit" disabled={busy || !dirty} className="mt-2">
                {busy ? <Spinner size="sm" /> : 'Save retention policy'}
              </Button>
            </Form>

            {error && (
              <Alert color="danger" className="mt-3 mb-0">
                {error}
              </Alert>
            )}
            {success && (
              <Alert color="success" className="mt-3 mb-0">
                {success}
              </Alert>
            )}
          </>
        ) : null}
      </CardBody>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export function Settings() {
  return (
    <>
      <h2 className="mb-3">Settings</h2>
      <ContainerCard />
      <SchedulerCard />
      <RetentionCard />
      <ExclusionsCard />
      <DbExportCard />
      <PasswordCard />
    </>
  )
}
