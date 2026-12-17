/**
 * AF-017 — run analytics, computed from the persisted run rows.
 *
 * Every number here is aggregated in plain code from the same
 * `workflow_runs` rows the dashboard reads (`/api/agents/runs` reads
 * the same collection, same user filter). There is no second store and
 * no sampled or invented value: a row with no duration contributes
 * nothing to the mean, a step with no duration contributes nothing to
 * the slowest list, and a status this module does not recognise counts
 * as in-progress, never as a success (the same rule as
 * `mapRunStatus` in `src/lib/runs/status.ts`, which this module
 * reuses for classification so the two surfaces cannot drift apart).
 *
 * "No duration" means the stored value is missing or zero: a finished
 * run that really took 0 ms does not exist in practice, and a row
 * whose duration was never recorded stores 0. An in-progress run's
 * duration is only a partial snapshot — the run has not finished — so
 * it contributes nothing to the mean either (R6(a)).
 *
 * All functions are pure: they take rows in and return numbers out.
 * The API handler does the reading; this module does the counting.
 * That split is what the phase-3 tests exercise directly.
 */

import { mapRunStatus } from '@/lib/runs/status'
import { utcDate } from '@/lib/analytics/dates'

export type AnalyticsStepStatus = 'ok' | 'failed' | 'skipped'

export type AnalyticsStep = {
  name: string
  type: string
  status: AnalyticsStepStatus
  durationMs: number
}

export type AnalyticsRunRow = {
  id: string
  agentId: string | null
  agentName: string | null
  kind: 'exec' | 'session'
  /** Raw stored status (`success`, `failed`, `cancelled`, `paused`, …). */
  status: unknown
  /** Milliseconds the run took; 0 when the row recorded no duration. */
  durationMs: number
  provider: string | null
  model: string | null
  steps: AnalyticsStep[]
  createdAt: string | null
}

export type RunBucket = 'succeeded' | 'failed' | 'cancelled' | 'in-progress' | 'session'

/** The outcome bucket one run counts in. Sessions are saved chats, not executions. */
export function classifyRun(row: AnalyticsRunRow): RunBucket {
  if (row.kind === 'session') return 'session'
  const display = mapRunStatus(row.status)
  if (display === 'success') return 'succeeded'
  if (display === 'failed') return 'failed'
  if (display === 'cancelled') return 'cancelled'
  return 'in-progress'
}

export type RunTotals = {
  /** All rows, exec + sessions (matches the dashboard summary's `total`). */
  total: number
  execTotal: number
  sessions: number
  succeeded: number
  failed: number
  cancelled: number
  inProgress: number
  /** Mean duration over exec runs with a real (recorded, positive) duration only — in-progress runs and rows with no duration contribute nothing; null when no exec run has one. */
  avgDurationMs: number | null
  /**
   * Succeeded / execTotal, null when there is no exec run. The
   * denominator is EVERY exec run, including in-progress and
   * cancelled ones: they are genuinely not successes, and leaving
   * them out would inflate the rate whenever runs are in flight or
   * were cancelled. Pinned by `tests/phase3/cases/analytics-accuracy.cjs`.
   */
  successRate: number | null
  lastRunAt: string | null
}

export function summarizeRuns(rows: AnalyticsRunRow[]): RunTotals {
  let execTotal = 0
  let sessions = 0
  let succeeded = 0
  let failed = 0
  let cancelled = 0
  let inProgress = 0
  let durationSum = 0
  let durationCount = 0
  let lastRunAt: string | null = null
  for (const row of rows) {
    const bucket = classifyRun(row)
    if (bucket === 'session') {
      sessions += 1
    } else {
      execTotal += 1
      // R6(a): only a decided run with a real (positive) duration
      // contributes to the mean. An in-progress run's duration is a
      // partial snapshot, and a 0/missing duration is no duration at
      // all — both used to drag the mean down (a run with no duration
      // added 0 to the sum while still counting in the divisor).
      if (bucket !== 'in-progress' && Number.isFinite(row.durationMs) && row.durationMs > 0) {
        durationSum += row.durationMs
        durationCount += 1
      }
      if (bucket === 'succeeded') succeeded += 1
      else if (bucket === 'failed') failed += 1
      else if (bucket === 'cancelled') cancelled += 1
      else inProgress += 1
    }
    if (row.createdAt && (!lastRunAt || row.createdAt > lastRunAt)) lastRunAt = row.createdAt
  }
  return {
    total: rows.length,
    execTotal,
    sessions,
    succeeded,
    failed,
    cancelled,
    inProgress,
    avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
    successRate: execTotal > 0 ? succeeded / execTotal : null,
    lastRunAt,
  }
}

export type AgentRunStats = {
  agentId: string | null
  agentName: string | null
  total: number
  succeeded: number
  failed: number
  cancelled: number
  inProgress: number
  avgDurationMs: number | null
  successRate: number | null
}

/** Per-agent totals, most runs first. Runs with no agentId group under null. */
export function summarizeByAgent(rows: AnalyticsRunRow[]): AgentRunStats[] {
  const byAgent = new Map<string, AnalyticsRunRow[]>()
  for (const row of rows) {
    if (row.kind === 'session') continue
    const key = row.agentId ?? ''
    const list = byAgent.get(key)
    if (list) list.push(row)
    else byAgent.set(key, [row])
  }
  const out: AgentRunStats[] = []
  for (const [key, list] of byAgent) {
    const totals = summarizeRuns(list)
    out.push({
      agentId: key === '' ? null : key,
      agentName: list.find((row) => row.agentName)?.agentName ?? null,
      total: totals.execTotal,
      succeeded: totals.succeeded,
      failed: totals.failed,
      cancelled: totals.cancelled,
      inProgress: totals.inProgress,
      avgDurationMs: totals.avgDurationMs,
      successRate: totals.successRate,
    })
  }
  out.sort((a, b) => b.total - a.total || (a.agentName ?? '').localeCompare(b.agentName ?? ''))
  return out
}

export type DailyPoint = {
  date: string
  total: number
  sessions: number
  succeeded: number
  failed: number
  cancelled: number
}

/**
 * One point per day for the last `days` days (UTC), oldest first.
 * Days with no runs still appear, with zeros — a gap in the chart is
 * a real gap, not a missing point. Rows with an unreadable date are
 * counted in the totals but cannot be placed on a day, so they are
 * left out of the series (and only the series).
 */
export function dailySeries(rows: AnalyticsRunRow[], days = 30, now = new Date()): DailyPoint[] {
  const dayCount = Math.min(90, Math.max(1, Math.floor(days) || 30))
  const points = new Map<string, DailyPoint>()
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  for (let i = dayCount - 1; i >= 0; i -= 1) {
    const d = new Date(today)
    d.setUTCDate(d.getUTCDate() - i)
    const key = d.toISOString().slice(0, 10)
    points.set(key, { date: key, total: 0, sessions: 0, succeeded: 0, failed: 0, cancelled: 0 })
  }
  for (const row of rows) {
    const date = utcDate(row.createdAt)
    const point = date ? points.get(date) : undefined
    if (!point) continue
    point.total += 1
    const bucket = classifyRun(row)
    if (bucket === 'session') point.sessions += 1
    else if (bucket === 'succeeded') point.succeeded += 1
    else if (bucket === 'failed') point.failed += 1
    else if (bucket === 'cancelled') point.cancelled += 1
  }
  return [...points.values()]
}

export type StepStats = {
  name: string
  type: string
  calls: number
  /** Runs that contain this step at least once. */
  runs: number
  avgDurationMs: number
  totalDurationMs: number
  failures: number
  failureRate: number | null
}

function groupSteps(rows: AnalyticsRunRow[]): Map<string, StepStats & { runIds: Set<string>; durationCalls: number }> {
  const grouped = new Map<string, StepStats & { runIds: Set<string>; durationCalls: number }>()
  for (const row of rows) {
    if (row.kind === 'session') continue
    for (const step of row.steps ?? []) {
      const key = `${step.type}::${step.name}`
      let entry = grouped.get(key)
      if (!entry) {
        entry = {
          name: step.name,
          type: step.type,
          calls: 0,
          runs: 0,
          avgDurationMs: 0,
          totalDurationMs: 0,
          failures: 0,
          failureRate: null,
          runIds: new Set<string>(),
          durationCalls: 0,
        }
        grouped.set(key, entry)
      }
      entry.calls += 1
      entry.runIds.add(row.id)
      // A step with no recorded duration (0) contributes nothing to
      // the average — same rule as the run mean above.
      if (Number.isFinite(step.durationMs) && step.durationMs > 0) {
        entry.totalDurationMs += step.durationMs
        entry.durationCalls += 1
      }
      if (step.status === 'failed') entry.failures += 1
    }
  }
  for (const entry of grouped.values()) {
    entry.runs = entry.runIds.size
    entry.avgDurationMs = entry.durationCalls > 0 ? Math.round(entry.totalDurationMs / entry.durationCalls) : 0
    entry.failureRate = entry.calls > 0 ? entry.failures / entry.calls : null
  }
  return grouped
}

/** Steps with the longest average duration — where runs spend their time. */
export function slowestSteps(rows: AnalyticsRunRow[], limit = 5): StepStats[] {
  const grouped = [...groupSteps(rows).values()]
  grouped.sort((a, b) => b.avgDurationMs - a.avgDurationMs || b.calls - a.calls)
  return grouped.slice(0, Math.max(0, limit)).map((entry) => toStepStats(entry))
}

/** Steps that fail most often, by failure count then failure rate. */
export function mostFailedSteps(rows: AnalyticsRunRow[], limit = 5): StepStats[] {
  const grouped = [...groupSteps(rows).values()].filter((entry) => entry.failures > 0)
  grouped.sort((a, b) => b.failures - a.failures || (b.failureRate ?? 0) - (a.failureRate ?? 0))
  return grouped.slice(0, Math.max(0, limit)).map((entry) => toStepStats(entry))
}

/** Drop the internal run-id set and duration counter before returning step stats. */
function toStepStats(entry: StepStats & { runIds: Set<string>; durationCalls: number }): StepStats {
  return {
    name: entry.name,
    type: entry.type,
    calls: entry.calls,
    runs: entry.runs,
    avgDurationMs: entry.avgDurationMs,
    totalDurationMs: entry.totalDurationMs,
    failures: entry.failures,
    failureRate: entry.failureRate,
  }
}

/**
 * Normalise one stored step into the analytics shape. Stored steps
 * come in two shapes: the run-summary shape (`status: 'ok' | 'failed'
 * | 'skipped'`) and the executor trace shape (`ok: boolean`). Either
 * is accepted; anything else reads as skipped, never as a success.
 */
export function normalizeAnalyticsStep(value: unknown): AnalyticsStep | null {
  if (!value || typeof value !== 'object') return null
  const step = value as Record<string, unknown>
  const name = typeof step.name === 'string' && step.name.trim() ? step.name.slice(0, 120) : 'Unnamed step'
  const type = typeof step.type === 'string' && step.type.trim() ? step.type.slice(0, 60) : 'unknown'
  let status: AnalyticsStepStatus = 'skipped'
  if (step.status === 'ok' || step.status === 'failed' || step.status === 'skipped') status = step.status
  else if (typeof step.ok === 'boolean') status = step.ok ? 'ok' : 'failed'
  const durationMs = Number.isFinite(Number(step.durationMs)) ? Math.max(0, Math.round(Number(step.durationMs))) : 0
  return { name, type, status, durationMs }
}

/** An ISO timestamp, or null when there is none or it does not parse. R6(c): a bad `createdAt` must never throw — one bad row used to 500 the whole GET /api/analytics with a RangeError. */
function safeCreatedAt(value: unknown): string | null {
  if (!value) return null
  const date = new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** Normalise one `workflow_runs` row into the analytics shape. */
export function toAnalyticsRunRow(row: Record<string, unknown>): AnalyticsRunRow {
  const steps = Array.isArray(row.steps)
    ? row.steps.map((s) => normalizeAnalyticsStep(s)).filter((s): s is AnalyticsStep => s !== null)
    : []
  return {
    id: String(row._id ?? ''),
    agentId: typeof row.agentId === 'string' ? row.agentId : null,
    agentName: typeof row.agentName === 'string' ? row.agentName : null,
    kind: row.kind === 'session' ? 'session' : 'exec',
    status: row.status ?? null,
    durationMs: Number.isFinite(Number(row.durationMs)) ? Math.max(0, Math.round(Number(row.durationMs))) : 0,
    provider: typeof row.provider === 'string' ? row.provider : null,
    model: typeof row.model === 'string' ? row.model : null,
    steps,
    createdAt: safeCreatedAt(row.createdAt),
  }
}
