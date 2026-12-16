/**
 * AF-017 — persistence for recorded model calls, and the billing read.
 *
 * The `model_calls` collection is the seam the model layer records
 * into: one row per model call that reported token counts, written by
 * `POST /api/analytics/model-calls` (see `src/app/api/analytics/
 * handler.ts`) and — since R6(b) — by the run paths themselves via
 * `recordCompletionCall` (`src/lib/analytics/recordCall.ts`), called
 * once per completed LLM call with the counts `chatCompletion`
 * reports. A recorded call is the only way a run ever gets a priced
 * cost; a run with no recorded call falls back to the derived calls
 * in `cost.ts` (tokens unknown, cost unknown).
 *
 * `getCostSummaryForBilling` is the read function the billing lane
 * (AF-020) should call: it returns the owner's cost totals for a
 * period without re-implementing any cost math. Read-only — it writes
 * nothing.
 */

import type { Db } from 'mongodb'

import { buildRunCost, estimateModelCallCost, summarizeCosts, type ModelCall, type RunCost } from './cost'
import { toAnalyticsRunRow, type AnalyticsRunRow } from './stats'

export const MODEL_CALLS_COLLECTION = 'model_calls'

export type StoredModelCall = ModelCall & {
  userId: string
  createdAt: Date
}

export async function recordModelCall(
  db: Db,
  call: {
    userId: string
    runId: string | null
    agentId: string | null
    provider: string | null
    model: string | null
    inputTokens: number | null
    outputTokens: number | null
    durationMs: number
  },
): Promise<string> {
  const doc: StoredModelCall = {
    userId: call.userId,
    runId: call.runId,
    agentId: call.agentId,
    provider: call.provider,
    model: call.model,
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    durationMs: call.durationMs,
    tokensKnown: call.inputTokens !== null && call.outputTokens !== null,
    costUsd: estimateModelCallCost(call),
    source: 'recorded',
    createdAt: new Date(),
  }
  const result = await db.collection(MODEL_CALLS_COLLECTION).insertOne(doc)
  return String(result.insertedId)
}

export async function getModelCallsForUser(db: Db, userId: string, limit = 5000): Promise<StoredModelCall[]> {
  const rows = await db
    .collection(MODEL_CALLS_COLLECTION)
    .find({ userId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray()
  return rows.map((row) => toStoredModelCall(row))
}

export async function getModelCallsForRun(db: Db, userId: string, runId: string): Promise<StoredModelCall[]> {
  const rows = await db.collection(MODEL_CALLS_COLLECTION).find({ userId, runId }).sort({ createdAt: -1 }).toArray()
  return rows.map((row) => toStoredModelCall(row))
}

function toStoredModelCall(row: Record<string, unknown>): StoredModelCall {
  // NB: `Number(null)` is 0 — a plain Number() coercion would turn an
  // honestly-unknown token count into 0 tokens and price the call at
  // $0. Only a real finite number counts; anything else stays null.
  const tokensOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
  const inputTokens = tokensOrNull(row.inputTokens)
  const outputTokens = tokensOrNull(row.outputTokens)
  return {
    userId: typeof row.userId === 'string' ? row.userId : '',
    runId: typeof row.runId === 'string' ? row.runId : null,
    agentId: typeof row.agentId === 'string' ? row.agentId : null,
    provider: typeof row.provider === 'string' ? row.provider : null,
    model: typeof row.model === 'string' ? row.model : null,
    inputTokens,
    outputTokens,
    durationMs: Number.isFinite(Number(row.durationMs)) ? Math.max(0, Math.round(Number(row.durationMs))) : 0,
    tokensKnown: row.tokensKnown === true,
    costUsd:
      typeof row.costUsd === 'number'
        ? row.costUsd
        : estimateModelCallCost({
            model: typeof row.model === 'string' ? row.model : null,
            inputTokens,
            outputTokens,
          }),
    source: 'recorded',
    createdAt: row.createdAt ? new Date(String(row.createdAt)) : new Date(),
  }
}

export type ModelCallInput =
  | { ok: true; call: Omit<StoredModelCall, 'userId' | 'tokensKnown' | 'costUsd' | 'source' | 'createdAt'> }
  | { ok: false; error: string }

/**
 * Validate a model-call record from an API caller. Token counts are
 * optional — a call that did not report them is still recorded, with
 * nulls, so the cost stays honestly unknown instead of the call being
 * dropped or the tokens guessed.
 */
export function normalizeModelCallInput(body: unknown): ModelCallInput {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid request body.' }
  const input = body as Record<string, unknown>
  const provider = typeof input.provider === 'string' && input.provider.trim() ? input.provider.slice(0, 60) : null
  const model = typeof input.model === 'string' && input.model.trim() ? input.model.slice(0, 120) : null
  if (!model) return { ok: false, error: 'A model call must name its model.' }
  const inputTokens =
    input.inputTokens === null || input.inputTokens === undefined
      ? null
      : Number.isFinite(Number(input.inputTokens)) && Number(input.inputTokens) >= 0
        ? Math.round(Number(input.inputTokens))
        : NaN
  const outputTokens =
    input.outputTokens === null || input.outputTokens === undefined
      ? null
      : Number.isFinite(Number(input.outputTokens)) && Number(input.outputTokens) >= 0
        ? Math.round(Number(input.outputTokens))
        : NaN
  if (Number.isNaN(inputTokens) || Number.isNaN(outputTokens)) {
    return { ok: false, error: 'Token counts must be whole numbers of 0 or more, or left out.' }
  }
  const durationMs =
    input.durationMs === null || input.durationMs === undefined
      ? 0
      : Number.isFinite(Number(input.durationMs)) && Number(input.durationMs) >= 0
        ? Math.round(Number(input.durationMs))
        : NaN
  if (Number.isNaN(durationMs)) return { ok: false, error: 'durationMs must be 0 or more.' }
  return {
    ok: true,
    call: {
      runId: typeof input.runId === 'string' && input.runId.trim() ? input.runId.slice(0, 64) : null,
      agentId: typeof input.agentId === 'string' && input.agentId.trim() ? input.agentId.slice(0, 64) : null,
      provider,
      model,
      inputTokens,
      outputTokens,
      durationMs,
    },
  }
}

export type BillingCostSummary = {
  userId: string
  period: { since: string | null; until: string }
  /** Estimated USD over priced runs only; see `unknownCostRuns`. */
  totalEstimatedUsd: number
  knownCostRuns: number
  unknownCostRuns: number
  byAgent: Array<{
    agentId: string | null
    agentName: string | null
    estimatedCostUsd: number
    knownCostRuns: number
    unknownCostRuns: number
  }>
  ratesNote: string
  estimated: true
}

/**
 * Billing read (AF-020): the owner's cost totals for a period.
 * Read-only. `since` bounds the window; without it, all recorded
 * history is counted. Cost math lives in `cost.ts` — this function
 * only reads rows and calls it.
 */
export async function getCostSummaryForBilling(
  db: Db,
  userId: string,
  opts: { since?: Date } = {},
): Promise<BillingCostSummary> {
  const match: Record<string, unknown> = { userId }
  if (opts.since) match.createdAt = { $gte: opts.since }
  const rows = await db.collection('workflow_runs').find(match).sort({ createdAt: -1 }).limit(5000).toArray()
  const runs: AnalyticsRunRow[] = rows.map((row) => toAnalyticsRunRow(row as Record<string, unknown>))
  const calls = await getModelCallsForUser(db, userId)
  const byRun = new Map<string, ModelCall[]>()
  for (const call of calls) {
    if (!call.runId) continue
    const list = byRun.get(call.runId)
    if (list) list.push(call)
    else byRun.set(call.runId, [call])
  }
  const runCosts: RunCost[] = runs
    .filter((run) => run.kind === 'exec')
    .map((run) =>
      buildRunCost(
        {
          id: run.id,
          agentId: run.agentId,
          agentName: run.agentName,
          provider: run.provider,
          model: run.model,
          durationMs: run.durationMs,
          steps: run.steps.map((step) => ({ ...step, status: step.status })),
          createdAt: run.createdAt,
        },
        byRun.get(run.id) ?? [],
      ),
    )
  const totals = summarizeCosts(runCosts, 30)
  return {
    userId,
    period: { since: opts.since ? opts.since.toISOString() : null, until: new Date().toISOString() },
    totalEstimatedUsd: totals.totalEstimatedUsd,
    knownCostRuns: totals.knownCostRuns,
    unknownCostRuns: totals.unknownCostRuns,
    byAgent: totals.byAgent,
    ratesNote:
      'Estimated cost from labelled rates in src/lib/analytics/cost.ts — not live provider prices. ' +
      'Edit the rates to match your plan before relying on any figure here.',
    estimated: true,
  }
}
