/**
 * Durable execution queue (AF-013).
 *
 * A queued execution must not disappear if the HTTP request ends or a
 * worker restarts, so queue state lives in MongoDB — no new
 * infrastructure (Redis/BullMQ is a later evaluation, not this lane).
 * One row per queued execution in the `execution_queue` collection:
 *
 *   { userId, agentId, runId?, engine, input, mode, topK, history,
 *     opening, status, attempts, maxAttempts, idempotencyKey,
 *     nextAttemptAt, leaseOwner, leaseExpiresAt, leasedAt, lastError,
 *     result, createdAt, updatedAt, finishedAt }
 *
 * Statuses: 'queued' → 'leased' (claimed by a worker) → 'done' | 'dead'.
 * A failed attempt goes back to 'queued' with exponential backoff until
 * maxAttempts is reached, then to 'dead' + a row in `dead_letter_queue`.
 *
 * Lease ownership: a worker claims a job by atomically flipping it to
 * 'leased' with its own id and a lease expiry (updateOne filtered on
 * status 'queued', so two workers can never claim the same job). While
 * it executes it heartbeats the lease; if the worker dies, the lease
 * expires and `recoverStaleJobs` requeues the job — the run then resumes
 * from its checkpoint instead of starting over (see worker.ts).
 *
 * Fake-DB compatibility (Phase 3 tests): only find / findOne / insertOne
 * / updateOne / deleteOne / countDocuments and $set / $unset / $inc are
 * used — no updateMany, no $push, no aggregate, no transactions. Every
 * function takes an optional Db handle (tests pass the fake) and falls
 * back to getDb() otherwise.
 */

import { ObjectId, type Db } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import type { HistoryTurn } from '@/lib/workflow/nodeRunner'

export const ENGINE_QUEUE_COLLECTION = 'execution_queue'
export const ENGINE_DEAD_LETTER_COLLECTION = 'dead_letter_queue'

/** How long a claimed job stays owned before it is presumed orphaned. */
export const DEFAULT_LEASE_MS = 30_000
/** Attempts before a job is dead-lettered (1 initial try + 2 retries). */
export const DEFAULT_MAX_ATTEMPTS = 3
/** First retry delay; doubled per attempt, capped by MAX_BACKOFF_MS. */
export const DEFAULT_BASE_BACKOFF_MS = 1_000
export const MAX_BACKOFF_MS = 60_000

export type QueueJobEngine = 'orchestrate' | 'runWorkflow'

export type QueueJobStatus = 'queued' | 'leased' | 'done' | 'failed' | 'dead'

export type QueueJob = {
  _id?: unknown
  userId: string
  agentId: string
  /** Existing workflow_runs row for 'orchestrate' jobs; null until the
   * worker creates it for 'runWorkflow' jobs. */
  runId?: string | null
  engine: QueueJobEngine
  input: string
  mode?: string
  topK?: number
  history?: HistoryTurn[]
  opening?: boolean
  status: QueueJobStatus
  attempts: number
  maxAttempts: number
  /** Stable key: re-enqueueing the same key returns the existing job
   * instead of a duplicate. Default: `run:<runId>` for orchestrate
   * jobs, a fresh random key for runWorkflow jobs. */
  idempotencyKey: string
  nextAttemptAt: Date
  leaseOwner?: string | null
  leaseExpiresAt?: Date | null
  leasedAt?: Date | null
  lastError?: string
  result?: { status?: string; runId?: string }
  createdAt: Date
  updatedAt: Date
  finishedAt?: Date
  /** Set on the returned object only (never stored) when an idempotent
   * re-enqueue returned the existing job instead of creating one. */
  deduplicated?: boolean
}

export type DeadLetterEntry = {
  _id?: unknown
  jobId: string
  runId?: string | null
  userId: string
  agentId: string
  engine: QueueJobEngine
  input: string
  mode?: string
  attempts: number
  lastError?: string
  /** 'dead' until an operator requeues it, then 'requeued'. */
  status: 'dead' | 'requeued'
  failedAt: Date
  createdAt: Date
}

async function resolveDb(db?: Db): Promise<Db> {
  return db ?? (await getDb())
}

/** Best-effort indexes for the queue + DLQ; never throws. */
export async function ensureEngineIndexes(db?: Db): Promise<void> {
  try {
    const handle = await resolveDb(db)
    await handle.collection(ENGINE_QUEUE_COLLECTION).createIndex({ status: 1, nextAttemptAt: 1 })
    await handle.collection(ENGINE_QUEUE_COLLECTION).createIndex({ userId: 1, idempotencyKey: 1 }, { unique: true })
    await handle.collection(ENGINE_QUEUE_COLLECTION).createIndex({ runId: 1 })
    await handle.collection(ENGINE_DEAD_LETTER_COLLECTION).createIndex({ userId: 1, status: 1 })
  } catch {
    // Index creation must never block enqueueing.
  }
}

export function queueIdempotencyKey(runId?: string | null): string {
  if (runId) return `run:${runId}`
  return `job:${new ObjectId().toHexString()}`
}

/**
 * Enqueue a run for durable execution. Idempotent on
 * (userId, idempotencyKey): a second enqueue with the same key returns
 * the existing job — a retried request can never double-queue the same
 * run. A 'done' or 'dead' job is returned as-is, never re-enqueued;
 * use requeueDeadLetter() to deliberately run a dead job again.
 */
export async function enqueueRun(
  args: {
    userId: string
    agentId: string
    runId?: string | null
    engine: QueueJobEngine
    input: string
    mode?: string
    topK?: number
    history?: HistoryTurn[]
    opening?: boolean
    idempotencyKey?: string
    maxAttempts?: number
  },
  db?: Db,
): Promise<QueueJob> {
  const handleDb = await resolveDb(db)
  await ensureEngineIndexes(handleDb)
  const idempotencyKey = args.idempotencyKey ?? queueIdempotencyKey(args.runId ?? null)
  const existing = (await handleDb.collection(ENGINE_QUEUE_COLLECTION).findOne({
    userId: args.userId,
    idempotencyKey,
  })) as unknown as QueueJob | null
  if (existing) {
    // Same key, different work is a caller bug, not a duplicate: handing
    // back the other agent's job would report 'queued' for a run that
    // will never happen.
    if (
      existing.agentId !== args.agentId ||
      existing.engine !== args.engine ||
      existing.input !== args.input
    ) {
      throw Object.assign(
        new Error('That idempotency key was already used for a different run. Use a new key.'),
        { status: 409 },
      )
    }
    return { ...existing, deduplicated: true }
  }

  const now = new Date()
  const job: QueueJob = {
    userId: args.userId,
    agentId: args.agentId,
    runId: args.runId ?? null,
    engine: args.engine,
    input: args.input,
    mode: args.mode,
    topK: args.topK,
    history: args.history,
    opening: args.opening,
    status: 'queued',
    attempts: 0,
    maxAttempts: Math.min(10, Math.max(1, Math.floor(args.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) || DEFAULT_MAX_ATTEMPTS)),
    idempotencyKey,
    nextAttemptAt: now,
    leaseOwner: null,
    leaseExpiresAt: null,
    leasedAt: null,
    createdAt: now,
    updatedAt: now,
  }
  try {
    const result = await handleDb.collection(ENGINE_QUEUE_COLLECTION).insertOne(job as unknown as Record<string, unknown>)
    return { ...job, _id: result.insertedId }
  } catch (error) {
    const winner = (await handleDb.collection(ENGINE_QUEUE_COLLECTION).findOne({
      userId: args.userId,
      idempotencyKey,
    })) as unknown as QueueJob | null
    if (winner && winner.agentId === args.agentId && winner.input === args.input) {
      return { ...winner, deduplicated: true }
    }
    throw error
  }
}

/** One due, queued job, oldest first. Null when the queue is empty. */
export async function claimNextJob(
  workerId: string,
  options?: { leaseMs?: number; now?: Date },
  db?: Db,
): Promise<QueueJob | null> {
  const handleDb = await resolveDb(db)
  const leaseMs = options?.leaseMs ?? DEFAULT_LEASE_MS
  const now = options?.now ?? new Date()
  const due = await handleDb
    .collection(ENGINE_QUEUE_COLLECTION)
    .find({ status: 'queued', nextAttemptAt: { $lte: now } })
    .sort({ createdAt: 1 })
    .toArray()
  for (const candidate of due) {
    const leaseExpiresAt = new Date(now.getTime() + leaseMs)
    // Atomic claim: only the worker whose update matches the still-queued
    // row owns the job — a second worker's update matches 0 documents.
    const claimed = await handleDb.collection(ENGINE_QUEUE_COLLECTION).updateOne(
      { _id: candidate._id, status: 'queued' },
      {
        $set: {
          status: 'leased',
          leaseOwner: workerId,
          leaseExpiresAt,
          leasedAt: now,
          updatedAt: now,
        },
      },
    )
    if (claimed.modifiedCount > 0) {
      const job = (await handleDb
        .collection(ENGINE_QUEUE_COLLECTION)
        .findOne({ _id: candidate._id })) as unknown as QueueJob | null
      if (job) return job
    }
    // Lost the race on this candidate — try the next due job.
  }
  return null
}

/**
 * Extend a held lease. Returns false when the job is no longer leased
 * to this worker (lease lost or job finished) — the caller must stop
 * executing and let the new owner take over.
 */
export async function heartbeatJob(
  jobId: string,
  workerId: string,
  options?: { leaseMs?: number; now?: Date },
  db?: Db,
): Promise<boolean> {
  const handleDb = await resolveDb(db)
  const leaseMs = options?.leaseMs ?? DEFAULT_LEASE_MS
  const now = options?.now ?? new Date()
  const result = await handleDb.collection(ENGINE_QUEUE_COLLECTION).updateOne(
    { _id: new ObjectId(jobId), leaseOwner: workerId, status: 'leased' },
    { $set: { leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: now } },
  )
  return result.modifiedCount > 0
}

/** Mark a leased job done. False when the lease is no longer ours. */
export async function completeJob(
  jobId: string,
  workerId: string,
  result?: { status?: string; runId?: string },
  db?: Db,
): Promise<boolean> {
  const handleDb = await resolveDb(db)
  const now = new Date()
  const set: Record<string, unknown> = {
    status: 'done',
    updatedAt: now,
    finishedAt: now,
    leaseOwner: null,
    leaseExpiresAt: null,
  }
  if (result) set.result = result
  const done = await handleDb.collection(ENGINE_QUEUE_COLLECTION).updateOne(
    { _id: new ObjectId(jobId), leaseOwner: workerId, status: 'leased' },
    { $set: set },
  )
  return done.modifiedCount > 0
}

export type FailJobOutcome =
  | { disposition: 'retry'; attempts: number; nextAttemptAt: Date }
  | { disposition: 'dead'; attempts: number }

/**
 * Record a failed attempt. Retries go back to 'queued' with exponential
 * backoff (base, 2x base, 4x base … capped); once maxAttempts is
 * reached the job is 'dead' and a dead-letter row is written — the run
 * row is terminal-failed too, so the dashboard never shows a dead run
 * as still queued. The caller keeps the lease filter: a worker that
 * lost its lease cannot fail another worker's job.
 */
export async function failJob(
  jobId: string,
  workerId: string,
  error: string,
  options?: { baseBackoffMs?: number; now?: Date; retryable?: boolean },
  db?: Db,
): Promise<FailJobOutcome> {
  const handleDb = await resolveDb(db)
  const now = options?.now ?? new Date()
  const job = (await handleDb
    .collection(ENGINE_QUEUE_COLLECTION)
    .findOne({ _id: new ObjectId(jobId), leaseOwner: workerId, status: 'leased' })) as unknown as QueueJob | null
  if (!job) return { disposition: 'retry', attempts: 0, nextAttemptAt: now }
  const attempts = (job.attempts ?? 0) + 1
  const baseBackoffMs = options?.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS
  const maxAttempts = job.maxAttempts ?? DEFAULT_MAX_ATTEMPTS

  if (attempts >= maxAttempts || options?.retryable === false) {
    const deadUpdate = await handleDb.collection(ENGINE_QUEUE_COLLECTION).updateOne(
      { _id: new ObjectId(jobId), leaseOwner: workerId, status: 'leased' },
      {
        $set: {
          status: 'dead',
          attempts,
          lastError: error,
          updatedAt: now,
          finishedAt: now,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
      },
    )
    if (deadUpdate.modifiedCount === 0) {
      return { disposition: 'retry', attempts: job.attempts ?? 0, nextAttemptAt: now }
    }
    await handleDb.collection(ENGINE_DEAD_LETTER_COLLECTION).insertOne({
      jobId: String(job._id ?? jobId),
      runId: job.runId ?? null,
      userId: job.userId,
      agentId: job.agentId,
      engine: job.engine,
      input: job.input,
      mode: job.mode,
      attempts,
      lastError: error,
      status: 'dead',
      failedAt: now,
      createdAt: now,
    } as unknown as Record<string, unknown>)
    // The dashboard reads the run row: a dead job's run is failed, never
    // left claiming to be queued or running.
    if (job.runId) {
      await handleDb
        .collection('workflow_runs')
        .updateOne(
          { _id: new ObjectId(job.runId), userId: job.userId },
          { $set: { status: 'failed', output: { error }, finishedAt: now } },
        )
        .catch(() => undefined)
    }
    return { disposition: 'dead', attempts }
  }

  const delayMs = Math.min(MAX_BACKOFF_MS, baseBackoffMs * 2 ** (attempts - 1))
  const nextAttemptAt = new Date(now.getTime() + delayMs)
  await handleDb.collection(ENGINE_QUEUE_COLLECTION).updateOne(
    { _id: new ObjectId(jobId), leaseOwner: workerId, status: 'leased' },
    {
      $set: {
        status: 'queued',
        attempts,
        lastError: error,
        nextAttemptAt,
        updatedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        leasedAt: null,
      },
    },
  )
  return { disposition: 'retry', attempts, nextAttemptAt }
}

/**
 * Crash recovery: requeue jobs whose lease expired without a heartbeat
 * (their worker died), and finish jobs whose run already reached a
 * terminal state (the worker died after the run finished but before it
 * acknowledged the job — re-running it would duplicate the run).
 * Returns what was recovered, so callers can log it.
 */
export async function recoverStaleJobs(
  options?: { now?: Date },
  db?: Db,
): Promise<{ requeued: number; completed: number }> {
  const handleDb = await resolveDb(db)
  const now = options?.now ?? new Date()
  const stale = await handleDb
    .collection(ENGINE_QUEUE_COLLECTION)
    .find({ status: 'leased', leaseExpiresAt: { $lt: now } })
    .toArray()
  let requeued = 0
  let completed = 0
  for (const row of stale) {
    const job = row as unknown as QueueJob
    let terminal = false
    let runStatus = ''
    if (job.runId) {
      const run = await handleDb
        .collection('workflow_runs')
        .findOne({ _id: new ObjectId(String(job.runId)), userId: job.userId })
      // Terminal across both run vocabularies in this codebase:
      // the orchestrator writes 'completed'/'cancelled', runWorkflow
      // writes 'success', statuses.ts writes 'canceled'.
      runStatus = String(run?.status ?? '')
      // Orchestrate 'failed' runs resume from checkpoint by design;
      // a failed runWorkflow run must never be re-executed.
      terminal = ['completed', 'success', 'cancelled', 'canceled', 'crashed'].includes(runStatus) ||
        (job.engine !== 'orchestrate' && ['failed', 'error'].includes(runStatus))
    }
    const staleFilter = {
      _id: job._id as ObjectId,
      status: 'leased',
      leaseExpiresAt: { $lt: now },
    }
    if (terminal) {
      const doneUpdate = await handleDb.collection(ENGINE_QUEUE_COLLECTION).updateOne(
        staleFilter,
        {
          $set: {
            status: 'done',
            updatedAt: now,
            finishedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            result: { status: runStatus, runId: job.runId ?? undefined },
          },
        },
      )
      if (doneUpdate.modifiedCount > 0) completed += 1
    } else {
      const requeueUpdate = await handleDb.collection(ENGINE_QUEUE_COLLECTION).updateOne(
        staleFilter,
        {
          $set: {
            status: 'queued',
            nextAttemptAt: now,
            updatedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            leasedAt: null,
          },
        },
      )
      if (requeueUpdate.modifiedCount > 0) requeued += 1
    }
  }
  return { requeued, completed }
}

export async function getJob(jobId: string, db?: Db): Promise<QueueJob | null> {
  const handleDb = await resolveDb(db)
  return (await handleDb
    .collection(ENGINE_QUEUE_COLLECTION)
    .findOne({ _id: new ObjectId(jobId) })) as unknown as QueueJob | null
}

export async function listJobsForRun(
  userId: string,
  runId: string,
  db?: Db,
): Promise<QueueJob[]> {
  const handleDb = await resolveDb(db)
  return (await handleDb
    .collection(ENGINE_QUEUE_COLLECTION)
    .find({ userId, runId })
    .sort({ createdAt: -1 })
    .toArray()) as unknown as QueueJob[]
}

export async function listDeadLetter(userId: string, db?: Db): Promise<DeadLetterEntry[]> {
  const handleDb = await resolveDb(db)
  return (await handleDb
    .collection(ENGINE_DEAD_LETTER_COLLECTION)
    .find({ userId })
    .sort({ createdAt: -1 })
    .toArray()) as unknown as DeadLetterEntry[]
}

/**
 * Operator requeue of a dead job: a fresh job (new idempotency key, so
 * the idempotent enqueue does not just return the dead row) carrying
 * the same payload, and the DLQ entry marked 'requeued'.
 */
export async function requeueDeadLetter(
  deadId: string,
  userId: string,
  db?: Db,
): Promise<QueueJob | null> {
  const handleDb = await resolveDb(db)
  const entry = (await handleDb.collection(ENGINE_DEAD_LETTER_COLLECTION).findOne({
    _id: new ObjectId(deadId),
    userId,
  })) as unknown as DeadLetterEntry | null
  if (!entry || entry.status !== 'dead') return null
  const job = await enqueueRun(
    {
      userId: entry.userId,
      agentId: entry.agentId,
      runId: entry.engine === 'orchestrate' ? (entry.runId ?? null) : null,
      engine: entry.engine,
      input: entry.input,
      mode: entry.mode,
      idempotencyKey: `job:${new ObjectId().toHexString()}`,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
    },
    handleDb,
  )
  await handleDb.collection(ENGINE_DEAD_LETTER_COLLECTION).updateOne(
    { _id: new ObjectId(deadId) },
    { $set: { status: 'requeued' } },
  )
  return job
}
