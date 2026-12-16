/**
 * AF-017 — analytics public surface.
 *
 * - `runStatus.ts`: the one label for every run status (the row-25 fix).
 * - `stats.ts`: run totals, per-agent totals, daily series, slowest /
 *   most-failed steps — pure aggregation over the persisted run rows.
 * - `cost.ts`: labelled rate table, cost estimates, derived model
 *   calls, report-only guardrails.
 * - `store.ts`: `model_calls` persistence and the billing read
 *   (`getCostSummaryForBilling` — AF-020 calls this, it writes
 *   nothing).
 * - `recordCall.ts`: `recordCompletionCall` — the seam the run paths
 *   record into, once per completed LLM call, with the token counts
 *   `chatCompletion` reports (R6(b)).
 */
export { labelForRunStatus, type RunStatusLabel, type RunStatusLamp } from './runStatus'
export { recordCompletionCall, type RecordCompletionCallInput } from './recordCall'
export {
  classifyRun,
  summarizeRuns,
  summarizeByAgent,
  dailySeries,
  slowestSteps,
  mostFailedSteps,
  normalizeAnalyticsStep,
  toAnalyticsRunRow,
  type AnalyticsRunRow,
  type AnalyticsStep,
  type AnalyticsStepStatus,
  type RunBucket,
  type RunTotals,
  type AgentRunStats,
  type DailyPoint,
  type StepStats,
} from './stats'
export {
  MODEL_RATES,
  RATES_NOTE,
  DEFAULT_COST_THRESHOLD_USD,
  roundUsd,
  estimateModelCallCost,
  deriveModelCalls,
  buildRunCost,
  summarizeCosts,
  flagCosts,
  type ModelRate,
  type ModelCall,
  type RunCost,
  type CostTotals,
  type CostFlags,
} from './cost'
export {
  MODEL_CALLS_COLLECTION,
  recordModelCall,
  getModelCallsForUser,
  getModelCallsForRun,
  normalizeModelCallInput,
  getCostSummaryForBilling,
  type StoredModelCall,
  type ModelCallInput,
  type BillingCostSummary,
} from './store'
