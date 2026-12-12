/**
 * Exactly-once step effects (AF-013, req 3).
 *
 * A retried step must not duplicate a protected side effect (sending a
 * message, calling a webhook, charging, …). Every protected step runs
 * under one stable idempotency key — `run:<runId>:node:<nodeId>` — and
 * its outcome is recorded in `step_effects`:
 *
 *   { _id: <idempotencyKey>, runId, userId, nodeId,
 *     status: 'claimed' | 'completed' | 'failed',
 *     result?, error?, createdAt, updatedAt }
 *
 * The claim is the `_id` itself, so the database's duplicate-key error
 * is the atomic guard: two workers claiming the same key cannot both
 * run the effect. `executeStepOnce`:
 *
 * - completed record exists → the stored result is replayed, the
 *   effect does NOT run again (exactly-once);
 * - claimed/failed record exists → the effect is NOT re-fired under
 *   the same key. A step that fired its effect and then failed is
 *   recorded as failed with the error — the caller surfaces that error
 *   instead of firing the side effect a second time. A deliberate
 *   fresh attempt needs a new key (same rule as Stripe idempotency
 *   keys). This is the honest boundary: a retry cannot both re-run a
 *   step and guarantee the effect fired only once unless the effect
 *   itself records its outcome atomically — which is the provider's
 *   job, not the queue's.
 *
 * Node re-execution inside one run (the orchestrator's checkpoint
 * resume) is the run-level form of the same guarantee: a task row
 * already 'completed' is never re-executed, so its side effect never
 * fires twice — proved by the durable-resume tests.
 */

import { getDb } from '@/lib/mongo/mongo'
import type { Collection, Db } from 'mongodb'

export const STEP_EFFECTS_COLLECTION = 'step_effects'

export type StepEffectStatus = 'claimed' | 'completed' | 'failed'

export type StepEffectRecord = {
  _id: string
  runId: string
  userId: string
  nodeId: string
  status: StepEffectStatus
  result?: unknown
  error?: string
  createdAt: Date
  updatedAt: Date
}

export function stepIdempotencyKey(runId: string, nodeId: string): string {
  return `run:${runId}:node:${nodeId}`
}

async function handle(db?: Db): Promise<Db> {
  return db ?? (await getDb())
}

function effectsCollection(handleDb: Db): Collection<StepEffectRecord> {
  return handleDb.collection<StepEffectRecord>(STEP_EFFECTS_COLLECTION)
}

export async function getStepEffect(
  idempotencyKey: string,
  db?: Db,
): Promise<StepEffectRecord | null> {
  const handleDb = await handle(db)
  return effectsCollection(handleDb).findOne({ _id: idempotencyKey })
}

export type StepOnceOutcome<T> =
  | { duplicate: false; completed: true; result: T }
  | { duplicate: false; completed: false; error: string }
  | { duplicate: true; completed: true; result: T }
  | { duplicate: true; completed: false; error: string }

/**
 * Run `effect` at most once for this key. The effect runs only when no
 * record exists yet; every later call with the same key replays the
 * stored outcome without running the effect again. Never throws for a
 * duplicate — the duplicate is the normal path.
 */
export async function executeStepOnce<T>(args: {
  runId: string
  userId: string
  nodeId: string
  idempotencyKey?: string
  effect: () => Promise<T>
}, db?: Db): Promise<StepOnceOutcome<T>> {
  const handleDb = await handle(db)
  const key = args.idempotencyKey ?? stepIdempotencyKey(args.runId, args.nodeId)
  const now = new Date()

  const existing = await getStepEffect(key, handleDb)
  if (existing) {
    if (existing.status === 'completed') {
      return { duplicate: true, completed: true, result: existing.result as T }
    }
    return {
      duplicate: true,
      completed: false,
      error: existing.error ?? 'This step was already attempted and did not complete.',
    }
  }

  try {
    await effectsCollection(handleDb).insertOne({
      _id: key,
      runId: args.runId,
      userId: args.userId,
      nodeId: args.nodeId,
      status: 'claimed',
      createdAt: now,
      updatedAt: now,
    })
  } catch (error) {
    // Duplicate-key (code 11000): another worker claimed the key first.
    // Re-read and replay whatever it recorded — never run the effect.
    if ((error as { code?: number })?.code === 11000) {
      const raced = await getStepEffect(key, handleDb)
      if (raced?.status === 'completed') {
        return { duplicate: true, completed: true, result: raced.result as T }
      }
      return {
        duplicate: true,
        completed: false,
        error: raced?.error ?? 'This step was already attempted and did not complete.',
      }
    }
    throw error
  }

  let result: T
  try {
    result = await args.effect()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Step failed'
    await effectsCollection(handleDb).updateOne(
      { _id: key },
      { $set: { status: 'failed', error: message, updatedAt: new Date() } },
    )
    return { duplicate: false, completed: false, error: message }
  }

  // Stored results stay small: long strings are capped, like stored steps.
  const storedResult =
    typeof result === 'string' && result.length > 2000 ? result.slice(0, 2000) : result
  await effectsCollection(handleDb).updateOne(
    { _id: key },
    { $set: { status: 'completed', result: storedResult, updatedAt: new Date() } },
  )
  return { duplicate: false, completed: true, result }
}
