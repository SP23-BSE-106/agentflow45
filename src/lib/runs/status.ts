/**
 * Map a stored run status to what the dashboard shows. Only an explicit
 * success/completed counts as a success: a run that is still running,
 * paused, or queued is in progress, and a cancelled run is cancelled.
 * The old mapping (`status === 'failed' ? 'failed' : 'success'`) counted
 * every non-failed row — including stuck `running` rows — as a success.
 */
export type DisplayRunStatus = 'success' | 'failed' | 'in-progress' | 'cancelled'

export function mapRunStatus(status: unknown): DisplayRunStatus {
  // Both run vocabularies: runWorkflow writes success/failed, the item
  // executor writes success/error/waiting, crash recovery writes
  // crashed/canceled. Every terminal spelling must map terminal — an
  // error/crashed run shown as in-progress is a zombie in the UI.
  if (status === 'failed' || status === 'error' || status === 'crashed') return 'failed'
  if (status === 'success' || status === 'completed') return 'success'
  if (status === 'cancelled' || status === 'canceled') return 'cancelled'
  return 'in-progress'
}
