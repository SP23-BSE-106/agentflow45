/**
 * Checkpoint persistence (AF-014).
 *
 * One append-only row per step boundary in `run_checkpoints` — the
 * run's state persisted BEFORE and AFTER every step, so a worker that
 * dies mid-run leaves a readable trail of what started and what
 * finished:
 *
 *   { runId, userId, nodeId, nodeName, phase: 'before' | 'after',
 *     status: 'started' | 'ok' | 'failed' | 'skipped',
 *     attempt, idempotencyKey, reused?, error?, summary?, createdAt }
 *
 * `attempt` counts prior checkpoints for the same node + 1, so a
 * retried node's rows read as attempt 1, 2, … in order. `reused` marks
 * a step the resume skipped because its task row was already
 * 'completed' — its output was reused, never re-executed.
 *
 * This is an audit trail, not the resume mechanism itself: resuming
 * reads the `agent_tasks` rows (completed tasks are skipped, their
 * outputs reused) and the `workflow_runs` row, exactly as the
 * sequential loop already does. The checkpoints prove — per step, in
 * the database — that the state was written before and after the step
 * ran, and they are what the dashboard's run view can show for a run
 * whose worker died mid-flight.
 *
 * Best-effort by design: recording never throws and never stops a run
 * (the same rule as `storeRunSteps`). A checkpoint write failure is
 * reported as `false`, not an exception.
 */

import { getDb } from '@/lib/mongo/mongo'
import type { Db } from 'mongodb'
import { scrubStepText } from '@/lib/mongo/workflowRun'
import { stepIdempotencyKey } from '@/lib/engine/idempotency'

export const RUN_CHECKPOINTS_COLLECTION = 'run_checkpoints'

export type CheckpointPhase = 'before' | 'after'
export type CheckpointStatus = 'started' | 'ok' | 'failed' | 'skipped'

export type RunCheckpoint = {
  _id?: unknown
  runId: string
  userId: string
  nodeId: string
  nodeName: string
  phase: CheckpointPhase
  status: CheckpointStatus
  attempt: number
  idempotencyKey: string
  reused?: boolean
  error?: string
  /** Trimmed, key-scrubbed output summary (never key material). */
  summary?: string
  createdAt: Date
}

async function handle(db?: Db): Promise<Db> {
  return db ?? (await getDb())
}

/**
 * Append one checkpoint row. Never throws — returns false when the
 * write failed, so callers can keep executing.
 */
export async function recordCheckpoint(
  args: {
    runId: string
    userId: string
    nodeId: string
    nodeName: string
    phase: CheckpointPhase
    status: CheckpointStatus
    reused?: boolean
    error?: string
    output?: unknown
  },
  db?: Db,
): Promise<boolean> {
  try {
    const handleDb = await handle(db)
    const attempt =
      (await handleDb
        .collection(RUN_CHECKPOINTS_COLLECTION)
        .countDocuments({ runId: args.runId, nodeId: args.nodeId })) + 1
    const summary =
      args.output === undefined
        ? undefined
        : scrubStepText(
            typeof args.output === 'string' ? args.output : JSON.stringify(args.output) ?? '',
          ).slice(0, 200)
    const row: RunCheckpoint = {
      runId: args.runId,
      userId: args.userId,
      nodeId: args.nodeId,
      nodeName: args.nodeName,
      phase: args.phase,
      status: args.status,
      attempt,
      idempotencyKey: stepIdempotencyKey(args.runId, args.nodeId),
      ...(args.reused ? { reused: true } : {}),
      ...(args.error ? { error: args.error.slice(0, 500) } : {}),
      ...(summary ? { summary } : {}),
      createdAt: new Date(),
    }
    await handleDb
      .collection(RUN_CHECKPOINTS_COLLECTION)
      .insertOne(row as unknown as Record<string, unknown>)
    return true
  } catch {
    return false
  }
}

/** All checkpoints for a run, oldest first. */
export async function getCheckpoints(
  runId: string,
  userId: string,
  db?: Db,
): Promise<RunCheckpoint[]> {
  const handleDb = await handle(db)
  return (await handleDb
    .collection(RUN_CHECKPOINTS_COLLECTION)
    .find({ runId, userId })
    .sort({ createdAt: 1 })
    .toArray()) as unknown as RunCheckpoint[]
}

/** Node ids with a finished ('after', 'ok') checkpoint — the resume set. */
export async function getCompletedNodeIds(
  runId: string,
  userId: string,
  db?: Db,
): Promise<Set<string>> {
  const rows = await getCheckpoints(runId, userId, db)
  return new Set(
    rows.filter((r) => r.phase === 'after' && r.status === 'ok').map((r) => r.nodeId),
  )
}
