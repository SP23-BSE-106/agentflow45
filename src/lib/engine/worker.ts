/**
 * Durable worker pool (AF-013 / AF-014).
 *
 * One worker = one loop iteration: claim a queued job (atomic, leased),
 * heartbeat the lease while it executes, then acknowledge it done or
 * failed (retry with backoff, or dead-letter). `runWorkerLoop` polls
 * for production use; tests call `processNextJob` directly.
 *
 * Crash safety: if the worker process dies mid-run, the heartbeat
 * stops, the lease expires, and `recoverStaleJobs` requeues the job.
 * The next worker re-executes it through `resumeRun`, which resumes
 * from the checkpoint — completed tasks are skipped and their outputs
 * reused, so no step runs twice and no completed run is re-run (the
 * pre-execution guard below also finishes jobs whose run already
 * reached a terminal state instead of executing them again).
 *
 * BYOK boundary: a queued run never carries a caller-supplied provider
 * key — keys are never persisted in a job row. A queued run executes
 * on the stored / agent / environment key chain, exactly like a
 * resumed run; a BYOK-only caller must use the inline path (see
 * /api/execute, which refuses async when a caller key is present).
 */

import type { Db } from 'mongodb'
import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import {
  claimNextJob,
  completeJob,
  failJob,
  heartbeatJob,
  type QueueJob,
} from '@/lib/engine/queue'
import { resumeRun } from '@/lib/orchestration/orchestrator'
import { runWorkflow } from '@/lib/workflow/runWorkflow'
import { sleep } from '@/lib/sleep'
import { isRetryableError } from '@/lib/orchestration/evaluator'

export type JobOutcome = 'completed' | 'failed' | 'paused' | 'cancelled'

export type JobExecutorResult = {
  status: JobOutcome
  runId?: string
  error?: string
}

export type JobExecutor = (job: QueueJob, db: Db) => Promise<JobExecutorResult>

/**
 * The production executor: orchestrate jobs resume their stored run
 * from its checkpoint; runWorkflow jobs run the single-agent engine,
 * which creates its own workflow_runs row and returns its id.
 */
export async function defaultJobExecutor(job: QueueJob, db: Db): Promise<JobExecutorResult> {
  if (job.engine === 'orchestrate') {
    if (!job.runId) throw new Error('Orchestrate job has no run id')
    const result = await resumeRun({ runId: job.runId, userId: job.userId })
    const error =
      result.status === 'failed' && result.output != null && typeof result.output === 'object'
        ? String((result.output as Record<string, unknown>).error ?? 'Run failed')
        : undefined
    return { status: result.status, runId: result.runId, error }
  }
  const result = await runWorkflow({
    db,
    userId: job.userId,
    agentId: job.agentId,
    input: job.input,
    // Absent job topK stays absent: runWorkflow resolves the
    // saved workspace default instead of a pinned 3.
    topK: job.topK,
    history: job.history ?? [],
    opening: job.opening ?? false,
  })
  return {
    status: result.ok ? 'completed' : 'failed',
    runId: result.runId,
    error: result.ok ? undefined : (result.error ?? 'Execution failed'),
  }
}

export type ProcessNextJobResult =
  | { processed: false }
  | { processed: true; jobId: string; outcome: 'done' | 'retry' | 'dead' | 'already-terminal' }

/**
 * Claim and execute one queued job. Returns { processed: false } when
 * the queue is empty. The heartbeat timer is always cleared — a worker
 * that forgets its timer keeps the test process alive.
 */
export async function processNextJob(
  workerId: string,
  options?: {
    leaseMs?: number
    baseBackoffMs?: number
    execute?: JobExecutor
    /** Testability seam: pin "now" so lease expiry is deterministic. */
    now?: Date
  },
  db?: Db,
): Promise<ProcessNextJobResult> {
  const handleDb = db ?? (await getDb())
  const leaseMs = options?.leaseMs ?? 30_000
  const job = await claimNextJob(workerId, { leaseMs, now: options?.now }, handleDb)
  if (!job) return { processed: false }
  const jobId = String(job._id)

  // Heartbeat at a third of the lease, so a slow step never loses the
  // job to recovery while this worker is still alive.
  const intervalMs = Math.min(10_000, Math.max(1_000, Math.floor(leaseMs / 3)))
  const timer = setInterval(() => {
    void heartbeatJob(jobId, workerId, { leaseMs }, handleDb).catch(() => undefined)
  }, intervalMs)
  // A lone interval must not keep a test process alive on its own.
  if (typeof timer.unref === 'function') timer.unref()

  try {
    // Pre-execution guard: a run that already reached a terminal state
    // (e.g. the previous worker died after the run finished but before
    // acknowledging the job) is finished, not re-executed. Terminal
    // across both run vocabularies: the orchestrator writes
    // 'completed'/'cancelled', runWorkflow writes 'success'.
    if (job.runId) {
      const run = await handleDb.collection('workflow_runs').findOne({
        _id: new ObjectId(job.runId),
        userId: job.userId,
      })
      if (!run) throw new Error('Run not found')
      const terminalStatuses = ['completed', 'success', 'cancelled', 'canceled', 'crashed',
        ...(job.engine !== 'orchestrate' ? ['failed', 'error'] : [])]
      if (terminalStatuses.includes(String(run.status))) {
        await completeJob(jobId, workerId, { status: String(run.status), runId: job.runId }, handleDb)
        return { processed: true, jobId, outcome: 'already-terminal' }
      }
    }

    const execute = options?.execute ?? defaultJobExecutor
    const result = await execute(job, handleDb)

    if (result.status === 'completed' || result.status === 'cancelled' || result.status === 'paused') {
      // 'paused' is not a failure: the queue's work is done and the
      // run waits on its stored checkpoint, not on a retry.
      await completeJob(
        jobId,
        workerId,
        { status: result.status, runId: result.runId ?? job.runId ?? undefined },
        handleDb,
      )
      return { processed: true, jobId, outcome: 'done' }
    }

    const failed = await failJob(jobId, workerId, result.error ?? 'Run failed', {
      baseBackoffMs: options?.baseBackoffMs,
      retryable: isRetryableError(result.error ?? ''),
    }, handleDb)
    return { processed: true, jobId, outcome: failed.disposition }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Worker failed'
    // A thrown executor error is infra/crash-shaped until proven
    // permanent: retry it (checkpoint resume makes re-entry safe for
    // orchestrate jobs). Clearly permanent refusals dead-letter.
    const permanent = /not found|paused|invalid|unauthori[sz]ed|forbidden|not live/i.test(message)
    const failed = await failJob(jobId, workerId, message, {
      baseBackoffMs: options?.baseBackoffMs,
      retryable: !permanent,
    }, handleDb)
    return { processed: true, jobId, outcome: failed.disposition }
  } finally {
    clearInterval(timer)
  }
}

/**
 * Poll the queue until `shouldStop()` is true. One iteration claims at
 * most one job; an empty queue sleeps `pollMs` between checks. This is
 * the production shape — the deployment (a long-lived worker process
 * or a scheduled trigger) owns the loop and the stop condition, not
 * the HTTP request lifecycle: a queued execution survives the request
 * that enqueued it.
 */
export async function runWorkerLoop(
  workerId: string,
  shouldStop: () => boolean,
  options?: {
    pollMs?: number
    leaseMs?: number
    baseBackoffMs?: number
    execute?: JobExecutor
    now?: Date
  },
  db?: Db,
): Promise<{ processed: number }> {
  const handleDb = db ?? (await getDb())
  const pollMs = options?.pollMs ?? 1_000
  let processed = 0
  while (!shouldStop()) {
    const result = await processNextJob(workerId, options, handleDb)
    if (result.processed) {
      processed += 1
      continue
    }
    await sleep(pollMs)
  }
  return { processed }
}
