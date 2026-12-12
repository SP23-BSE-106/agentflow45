/**
 * AF-017 — one label for every run status, in one place.
 *
 * The analytics page used to render `run.status === 'failed' ? 'Failed'
 * : 'Success'`, so every non-failed row — running, paused, queued,
 * cancelled — read as a success (lane-2 row 25). The stored status is
 * already richer than that: the runs API maps it through
 * `mapRunStatus` (success / failed / cancelled / in-progress), and the
 * raw row carries running / paused / queued separately. This helper
 * maps either spelling to the label the row must show, plus the lamp
 * class the page already uses. Unknown or missing statuses read as
 * "In progress" — never as a success.
 */
export type RunStatusLamp =
  | 'lamp-ok'
  | 'lamp-danger'
  | 'lamp-paused'
  | 'lamp-retired'
  | 'lamp-beta'
  | 'lamp-soon'

export type RunStatusLabel = {
  label: string
  lamp: RunStatusLamp
}

export function labelForRunStatus(status: unknown): RunStatusLabel {
  switch (status) {
    case 'success':
    case 'completed':
      return { label: 'Success', lamp: 'lamp-ok' }
    case 'failed':
      return { label: 'Failed', lamp: 'lamp-danger' }
    case 'cancelled':
    case 'canceled':
      return { label: 'Cancelled', lamp: 'lamp-retired' }
    case 'paused':
      return { label: 'Paused', lamp: 'lamp-paused' }
    case 'running':
      return { label: 'Running', lamp: 'lamp-beta' }
    case 'queued':
      return { label: 'Queued', lamp: 'lamp-soon' }
    case 'in-progress':
      // The collapsed display status from mapRunStatus: the run is
      // running, paused or queued, and this reader cannot tell which.
      return { label: 'In progress', lamp: 'lamp-beta' }
    default:
      return { label: 'In progress', lamp: 'lamp-beta' }
  }
}
