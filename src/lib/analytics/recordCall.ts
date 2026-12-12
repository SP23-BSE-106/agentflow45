/**
 * R6(b) — the seam the run paths record into.
 *
 * `chatCompletion` (`src/lib/llm.ts`) reports the token counts the
 * answering provider reported on `CompletionResult.usage` (nulls when
 * the provider reported none). The run paths call
 * `recordCompletionCall` once per completed LLM call, right after the
 * completion, and it persists those counts as a `model_calls` row via
 * `recordModelCall` — that is what turns a run's cost from "unknown"
 * into a priced estimate (see `cost.ts`: recorded calls win over the
 * derived, token-less calls).
 *
 * The call-site wiring lives in the run paths, not here — see the
 * eval-fix handoff for the exact sites (`runWorkflow.ts` no-graph
 * path, and `nodeRunner.ts` `invokeLlm`, which is the path the
 * orchestrator / string executor / item executor all flow through).
 *
 * Two guarantees, both load-bearing for the run paths:
 * - A call is recorded whether or not the provider reported counts.
 *   Nulls stay nulls: a call whose provider stayed silent costs
 *   "unknown", never a guessed number, and is never dropped.
 * - Recording never fails a run. A persistence failure is warned
 *   about once and returns null; the run completes exactly as if the
 *   recording had succeeded. Guest runs record nothing (`userId`
 *   `'guest'` has no owner, and no user ever reads those rows).
 */

import type { Db } from 'mongodb'

import type { CompletionUsage } from '@/lib/llm'
import { recordModelCall } from './store'

export type RecordCompletionCallInput = {
  userId: string
  /** The run's pre-generated row id, so the call joins its run's cost. Null only when the caller has no run id. */
  runId: string | null
  agentId: string | null
  provider: string | null
  model: string | null
  /** Token counts the provider reported, or nulls when it reported none. */
  usage?: CompletionUsage | null
  /** Milliseconds the completion took; 0 when the caller did not time it. */
  durationMs?: number
}

/**
 * Persist one completed LLM call's token counts. Returns the
 * `model_calls` row id, or null when the call was not recorded (guest
 * run, or a persistence failure — see the module header).
 */
export async function recordCompletionCall(db: Db, input: RecordCompletionCallInput): Promise<string | null> {
  if (!input.userId || input.userId === 'guest') return null
  try {
    return await recordModelCall(db, {
      userId: input.userId,
      runId: input.runId,
      agentId: input.agentId,
      provider: input.provider,
      model: input.model,
      inputTokens: input.usage?.inputTokens ?? null,
      outputTokens: input.usage?.outputTokens ?? null,
      durationMs: input.durationMs ?? 0,
    })
  } catch (error) {
    // Recording is telemetry, never load-bearing: warn once and let
    // the run complete. No key material can appear here — the input
    // carries counts and ids only.
    console.warn(
      '[analytics] model-call recording failed:',
      error instanceof Error ? error.message : String(error),
    )
    return null
  }
}
