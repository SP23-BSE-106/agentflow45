/**
 * AF-017 — cost tracking, estimated only, never blocking.
 *
 * The providers do not report token counts into the stored run rows
 * today, and this lane does not invent them: a model call whose
 * tokens are unknown costs "unknown", never a made-up number. Where a
 * call IS recorded with real token counts (see `recordModelCall` in
 * `store.ts` — the seam the LLM layer records into), the estimate is
 * tokens × the rate below.
 *
 * THE RATES ARE LABELLED ESTIMATES, NOT LIVE PROVIDER PRICES. They
 * are the lane's own round numbers for the models in
 * `LLM_PROVIDERS`, put here so the owner has something to edit — the
 * owner MUST check them against their own plan before relying on any
 * figure this module produces. Every API response and UI surface that
 * shows a cost carries `estimated: true` and the rates note, and a
 * model with no entry here costs "unknown", never an estimate from
 * another model's rate.
 */

import { utcDate } from '@/lib/analytics/dates'

export type ModelRate = {
  /** USD per 1,000,000 input tokens (labelled estimate — see above). */
  inputPerMillionUsd: number
  /** USD per 1,000,000 output tokens (labelled estimate — see above). */
  outputPerMillionUsd: number
}

export const MODEL_RATES: Record<string, ModelRate> = {
  'gemini-3.5-flash-lite': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 },
  'gemini-3.1-flash-lite': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 },
  'gemini-flash-lite-latest': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 },
  'gemini-3.8-flash': { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 },
  'gpt-4o-mini': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  'openai/gpt-4o': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
  'claude-sonnet-4-5': { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  'llama-3.3-70b-versatile': { inputPerMillionUsd: 0.59, outputPerMillionUsd: 0.79 },
  'openai/gpt-oss-120b': { inputPerMillionUsd: 0.33, outputPerMillionUsd: 0.71 },
  'grok-4.7': { inputPerMillionUsd: 2, outputPerMillionUsd: 6 },
  'moonshotai/kimi-k3.1-pro': { inputPerMillionUsd: 1, outputPerMillionUsd: 3 },
  'moonshotai/Kimi-K3:together': { inputPerMillionUsd: 1, outputPerMillionUsd: 3 },
  'moonshotai/Kimi-K3': { inputPerMillionUsd: 1, outputPerMillionUsd: 3 },
  'moonshot-v1-8k': { inputPerMillionUsd: 0.5, outputPerMillionUsd: 2 },
  'command-a-03-2025': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
}

export const RATES_NOTE =
  'Estimated cost from labelled rates in src/lib/analytics/cost.ts — not live provider prices. ' +
  'Edit the rates to match your plan before relying on any figure here.'

/** Default guardrail threshold in USD (report-only — see below). */
export const DEFAULT_COST_THRESHOLD_USD = 1

export type ModelCall = {
  runId: string | null
  agentId: string | null
  provider: string | null
  model: string | null
  /** Null when the provider did not report a count — never invented. */
  inputTokens: number | null
  outputTokens: number | null
  durationMs: number
  /** True only when both token counts were reported. */
  tokensKnown: boolean
  /** USD estimate, or null when the tokens or the rate are unknown. */
  costUsd: number | null
  /** 'recorded' (real token counts) or 'derived' (from the run row). */
  source: 'recorded' | 'derived'
}

export function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/** USD estimate for one call, or null when the tokens or the rate are unknown. */
export function estimateModelCallCost(call: {
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
}): number | null {
  if (!call.model) return null
  const rate = MODEL_RATES[call.model]
  if (!rate) return null
  if (call.inputTokens === null || call.outputTokens === null) return null
  return roundUsd(
    (call.inputTokens * rate.inputPerMillionUsd + call.outputTokens * rate.outputPerMillionUsd) / 1_000_000,
  )
}

function isLlmStepType(type: string): boolean {
  const t = type.trim().toLowerCase()
  return t === 'llm' || t === 'llm node'
}

/**
 * Derive the model calls of one run from its stored row. A step whose
 * type is an LLM step is one call; when a run has no LLM steps but
 * names a model, the run itself is one call (the model answered once
 * for the whole run). Every derived call carries its step/run
 * duration and provider/model — and null tokens, because the stored
 * row never reports them. Recorded calls (from `model_calls`) always
 * win over derived ones for the same run; see `buildRunCost`.
 */
export function deriveModelCalls(run: {
  id: string
  agentId: string | null
  provider: string | null
  model: string | null
  durationMs: number
  steps: Array<{ type: string; durationMs: number }>
}): ModelCall[] {
  const llmSteps = run.steps.filter((step) => isLlmStepType(step.type))
  if (llmSteps.length > 0) {
    return llmSteps.map((step) => ({
      runId: run.id,
      agentId: run.agentId,
      provider: run.provider,
      model: run.model,
      inputTokens: null,
      outputTokens: null,
      durationMs: step.durationMs,
      tokensKnown: false,
      costUsd: null,
      source: 'derived' as const,
    }))
  }
  if (run.model) {
    return [
      {
        runId: run.id,
        agentId: run.agentId,
        provider: run.provider,
        model: run.model,
        inputTokens: null,
        outputTokens: null,
        durationMs: run.durationMs,
        tokensKnown: false,
        costUsd: null,
        source: 'derived' as const,
      },
    ]
  }
  return []
}

export type RunCost = {
  runId: string
  agentId: string | null
  agentName: string | null
  provider: string | null
  model: string | null
  calls: ModelCall[]
  /** Sum of the calls' estimates, or null when no call could be priced. */
  estimatedCostUsd: number | null
  tokensKnown: boolean
  /** The run's stored steps, for the top-runs breakdown. */
  steps: Array<{ name: string; type: string; status: string; durationMs: number }>
  createdAt: string | null
}

/**
 * The cost of one run. Recorded calls (real token counts) are used
 * when they exist for the run; otherwise the calls are derived from
 * the row and cost "unknown". A run is `tokensKnown` only when every
 * call reported both counts.
 */
export function buildRunCost(
  run: {
    id: string
    agentId: string | null
    agentName: string | null
    provider: string | null
    model: string | null
    durationMs: number
    steps: Array<{ name: string; type: string; status: string; durationMs: number }>
    createdAt: string | null
  },
  recordedCalls: ModelCall[],
): RunCost {
  const calls =
    recordedCalls.length > 0
      ? recordedCalls.map((call) => ({ ...call, costUsd: estimateModelCallCost(call) }))
      : deriveModelCalls(run)
  const priced = calls.filter((call) => call.costUsd !== null)
  return {
    runId: run.id,
    agentId: run.agentId,
    agentName: run.agentName,
    provider: run.provider,
    model: run.model,
    calls,
    estimatedCostUsd:
      calls.length > 0 && priced.length === calls.length
        ? roundUsd(priced.reduce((sum, call) => sum + (call.costUsd ?? 0), 0))
        : null,
    tokensKnown: calls.length > 0 && calls.every((call) => call.tokensKnown),
    steps: run.steps,
    createdAt: run.createdAt,
  }
}

export type CostTotals = {
  /** Sum of priced runs only; runs that cost "unknown" are counted, not priced. */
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
  daily: Array<{ date: string; estimatedCostUsd: number; calls: number }>
}

export function summarizeCosts(runCosts: RunCost[], days = 30, now = new Date()): CostTotals {
  let totalEstimatedUsd = 0
  let knownCostRuns = 0
  let unknownCostRuns = 0
  const byAgent = new Map<string, CostTotals['byAgent'][number]>()
  const dayCount = Math.min(90, Math.max(1, Math.floor(days) || 30))
  const daily = new Map<string, { date: string; estimatedCostUsd: number; calls: number }>()
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  for (let i = dayCount - 1; i >= 0; i -= 1) {
    const d = new Date(today)
    d.setUTCDate(d.getUTCDate() - i)
    const key = d.toISOString().slice(0, 10)
    daily.set(key, { date: key, estimatedCostUsd: 0, calls: 0 })
  }
  for (const run of runCosts) {
    const key = run.agentId ?? ''
    let agent = byAgent.get(key)
    if (!agent) {
      agent = { agentId: run.agentId, agentName: run.agentName, estimatedCostUsd: 0, knownCostRuns: 0, unknownCostRuns: 0 }
      byAgent.set(key, agent)
    }
    if (run.estimatedCostUsd !== null) {
      totalEstimatedUsd = roundUsd(totalEstimatedUsd + run.estimatedCostUsd)
      agent.estimatedCostUsd = roundUsd(agent.estimatedCostUsd + run.estimatedCostUsd)
      agent.knownCostRuns += 1
      knownCostRuns += 1
    } else {
      agent.unknownCostRuns += 1
      unknownCostRuns += 1
    }
    const date = utcDate(run.createdAt)
    const point = date ? daily.get(date) : undefined
    if (point) {
      point.calls += run.calls.length
      if (run.estimatedCostUsd !== null) point.estimatedCostUsd = roundUsd(point.estimatedCostUsd + run.estimatedCostUsd)
    }
  }
  const byAgentList = [...byAgent.values()].sort(
    (a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.knownCostRuns + b.unknownCostRuns - (a.knownCostRuns + a.unknownCostRuns),
  )
  return { totalEstimatedUsd, knownCostRuns, unknownCostRuns, byAgent: byAgentList, daily: [...daily.values()] }
}

export type CostFlags = {
  thresholdUsd: number
  /** Runs over the threshold, most expensive first (report-only — nothing is blocked). */
  flagged: RunCost[]
  /** The 5 most expensive priced runs, with their step breakdown attached. */
  topRuns: RunCost[]
}

/**
 * Cost guardrails are REPORT-ONLY: they flag runs and agents whose
 * estimated cost crosses the threshold so the owner can see them.
 * Nothing here blocks, pauses, or refuses a run.
 */
export function flagCosts(runCosts: RunCost[], thresholdUsd: number): CostFlags {
  const threshold = Number.isFinite(thresholdUsd) && thresholdUsd >= 0 ? thresholdUsd : DEFAULT_COST_THRESHOLD_USD
  const priced = runCosts.filter((run) => run.estimatedCostUsd !== null)
  const sorted = [...priced].sort((a, b) => (b.estimatedCostUsd ?? 0) - (a.estimatedCostUsd ?? 0))
  return {
    thresholdUsd: threshold,
    flagged: sorted.filter((run) => (run.estimatedCostUsd ?? 0) > threshold),
    topRuns: sorted.slice(0, 5),
  }
}
