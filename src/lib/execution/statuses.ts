/**
 * Execution statuses.
 *
 * Records in `workflow_runs` use:
 *   new | running | waiting | success | error | crashed | canceled
 * Completed = crashed / error / success; terminal = completed + canceled.
 *
 * `markStaleRunsCrashed` is crash recovery: runs still marked `new` or
 * `running` long after they started (default: older than 30 minutes) are
 * presumed to have died with their process and are marked `crashed`.
 * Call it from the executions list endpoint and from run start — the item
 * executor calls it at the start of every run (best effort, never fatal).
 */

import type { Db } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'

export const EXECUTION_STATUSES = [
  'new',
  'running',
  'waiting',
  'success',
  'error',
  'crashed',
  'canceled',
] as const

export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number]

export const COMPLETED_STATUSES: ExecutionStatus[] = ['crashed', 'error', 'success']


export const TERMINAL_STATUSES: ExecutionStatus[] = [...COMPLETED_STATUSES, 'canceled']

// Terminal across BOTH run vocabularies in workflow_runs: the item
// executor writes success/error/crashed/canceled, runWorkflow writes
// success/failed, the orchestrator writes completed/cancelled. A
// 'failed' row is terminal even though it is not in EXECUTION_STATUSES.
const TERMINAL_SPELLINGS = [...TERMINAL_STATUSES, 'failed', 'completed', 'cancelled']
const COMPLETED_SPELLINGS = [...COMPLETED_STATUSES, 'failed', 'completed']

export function isCompletedStatus(status: string): boolean {
  return COMPLETED_SPELLINGS.includes(status)
}

export function isTerminalStatus(status: string): boolean {
  return TERMINAL_SPELLINGS.includes(status)
}

const DEFAULT_STALE_AFTER_MS = 30 * 60 * 1000

/**
 * Mark stale `new`/`running` runs `crashed`. Returns how many were marked.
 * Uses find + updateOne (not updateMany) so the same code runs against the
 * test fake DB as well as real MongoDB.
 */
export async function markStaleRunsCrashed(
  db?: Db,
  options?: { staleAfterMs?: number; userId?: string },
): Promise<number> {
  const handle = db ?? (await getDb())
  const staleAfterMs = options?.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
  const cutoff = new Date(Date.now() - staleAfterMs)
  const filter: Record<string, unknown> = { status: { $in: ['new', 'running'] } }
  if (options?.userId) filter.userId = options.userId
  const stale = await handle.collection('workflow_runs').find(filter).toArray()
  let marked = 0
  for (const run of stale) {
    let createdAt = run.createdAt instanceof Date ? run.createdAt : new Date(run.createdAt)
    if (Number.isNaN(createdAt.getTime())) {
      // No usable createdAt: fall back to the ObjectId's own timestamp
      // instead of leaving the row 'running' forever.
      const ts = (run._id as { getTimestamp?: () => Date })?.getTimestamp?.()
      if (!ts) continue
      createdAt = ts
    }
    if (createdAt >= cutoff) continue
    const result = await handle.collection('workflow_runs').updateOne(
      // Status guard: a run that finished between the find and this
      // update must not be overwritten as crashed.
      { _id: run._id, status: { $in: ['new', 'running'] } },
      { $set: { status: 'crashed', finishedAt: new Date(), error: 'Run did not finish; marked crashed.' } },
    )
    if (result.modifiedCount > 0) marked += 1
  }
  return marked
}
