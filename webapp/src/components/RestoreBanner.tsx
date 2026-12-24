import { Alert, Button, Progress } from 'reactstrap'
import { formatDate, type BackupMetadata, type RestoreState } from '../api'

// In-progress restore states (anything other than idle/completed/rolled_back/failed
// terminal markers we want to keep showing the banner for).
export const ACTIVE_RESTORE_STATES: ReadonlySet<RestoreState> = new Set<RestoreState>([
  'preparing',
  'extracting',
  'installing',
  'restarting',
  'verifying',
  'rolling_back'
])

export function RestoreBanner({
  status,
  onReset
}: {
  status: { state: RestoreState; progress: number; statusMessage: string; error?: string }
  onReset: () => void
}) {
  if (status.state === 'idle') return null

  const active = ACTIVE_RESTORE_STATES.has(status.state)
  const failed = status.state === 'failed' || status.state === 'rolled_back'
  const completed = status.state === 'completed'

  return (
    <Alert
      color={failed ? 'danger' : completed ? 'success' : 'info'}
      className="d-flex flex-column gap-2"
    >
      <div className="d-flex justify-content-between align-items-start">
        <div>
          <strong>Restore: {status.state}</strong>
          <div className="small">{status.statusMessage}</div>
          {completed && (
            <div className="small mt-1">
              <strong>Restart SignalK</strong> to use the restored settings. Settings you change
              before that can overwrite them. Backups leave out the installed plugins: if some are
              missing after the restart, for example on a new computer, install one of them from the
              App Store, and that brings back the others.
            </div>
          )}
          {status.error && <div className="small text-danger">Error: {status.error}</div>}
        </div>
        {!active && (
          <Button size="sm" outline color={failed ? 'danger' : 'success'} onClick={onReset}>
            Dismiss
          </Button>
        )}
      </div>
      {active && (
        <Progress
          animated
          striped
          value={status.progress}
          max={100}
          color={failed ? 'danger' : 'info'}
        >
          {status.progress > 0 ? `${status.progress.toFixed(0)}%` : ''}
        </Progress>
      )}
    </Alert>
  )
}

export function confirmRestore(b: BackupMetadata): boolean {
  return window.confirm(
    `Restore backup ${b.id.slice(0, 12)} (${formatDate(b.createdAt)})?\n\n` +
      'This OVERWRITES the current SignalK config. Restart the server afterwards ' +
      'to use the restored one, and change no settings before that. ' +
      'A safety backup is taken first, so the operation can be rolled back ' +
      'on failure — but any in-flight changes since the safety backup will be lost.'
  )
}
