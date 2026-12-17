/**
 * AF-017 — analytics API.
 *
 *   GET  /api/analytics — run totals, per-agent totals, daily series,
 *          slowest / most-failed steps, cost totals, top runs and
 *          threshold flags, plus the 50 most recent runs with their
 *          REAL status label (see `labelForRunStatus`).
 *   POST /api/analytics/model-calls — record one model call with the
 *          token counts its provider reported (the seam the model
 *          layer records into; see `src/lib/analytics/store.ts`).
 *
 * Everything is computed from the caller's own `workflow_runs` rows
 * (the same rows `/api/agents/runs` reads) and their own
 * `model_calls` rows. Guests see empty state, never another user's
 * numbers; a bad or expired session is a 401, never an empty
 * workspace. Cost figures are estimates from the labelled rates in
 * `src/lib/analytics/cost.ts` — never live provider prices.
 */

import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { getOptionalAuth, loginRequiredResponse, requireAuth } from '@/lib/auth/session'
import {
  buildRunCost,
  dailySeries,
  DEFAULT_COST_THRESHOLD_USD,
  flagCosts,
  getModelCallsForUser,
  labelForRunStatus,
  mostFailedSteps,
  normalizeModelCallInput,
  RATES_NOTE,
  recordModelCall,
  slowestSteps,
  summarizeByAgent,
  summarizeCosts,
  summarizeRuns,
  toAnalyticsRunRow,
  type ModelCall,
} from '@/lib/analytics'

/** Rows read per request; the summary covers everything fetched. */
const ROW_LIMIT = 5000
const RECENT_LIMIT = 50

async function requireUser(): Promise<{ userId: string } | NextResponse> {
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return auth
  return { userId: auth.userId }
}

function emptyPayload() {
  return {
    guest: true,
    // The daily series window; totals cover every fetched run.
    windowDays: 30,
    totals: {
      total: 0,
      execTotal: 0,
      sessions: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      inProgress: 0,
      avgDurationMs: null,
      successRate: null,
      lastRunAt: null,
    },
    byAgent: [],
    daily: [],
    slowestSteps: [],
    mostFailedSteps: [],
    cost: {
      estimated: true,
      ratesNote: RATES_NOTE,
      thresholdUsd: DEFAULT_COST_THRESHOLD_USD,
      totalEstimatedUsd: 0,
      knownCostRuns: 0,
      unknownCostRuns: 0,
      byAgent: [],
      daily: [],
      topRuns: [],
      flagged: [],
    },
    runs: [],
  }
}

export async function GET(request: NextRequest) {
  // Rate limit: reads 60/min per client IP (same shape as /api/agents/runs).
  const rl = await rateLimit(`analytics:read:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  const optional = await getOptionalAuth()
  // Database/config fault during verification: plain 503, never 401/guest.
  if (optional instanceof NextResponse) return optional
  if (optional === 'invalid') return loginRequiredResponse()
  if (optional === 'guest') return NextResponse.json(emptyPayload())

  const userId = optional.userId
  // `new URL(request.url)` — not `request.nextUrl`: the phase-3 suite
  // calls this handler with a plain platform Request, which has no
  // `nextUrl` (NextRequest-only), and `request.url` works in both.
  const params = new URL(request.url).searchParams
  const daysParam = params.get('days')
  const daysRaw = daysParam === null ? NaN : Number(daysParam)
  const days = Number.isFinite(daysRaw) ? Math.min(90, Math.max(1, Math.floor(daysRaw))) : 30
  const thresholdRaw = Number(params.get('costThresholdUsd'))
  const thresholdUsd =
    params.get('costThresholdUsd') === null
      ? DEFAULT_COST_THRESHOLD_USD
      : Number.isFinite(thresholdRaw) && thresholdRaw >= 0
        ? thresholdRaw
        : DEFAULT_COST_THRESHOLD_USD

  const db = await getDb()
  const rows = await db
    .collection('workflow_runs')
    .find({ userId })
    .sort({ createdAt: -1 })
    .limit(ROW_LIMIT)
    .toArray()
  const runs = rows.map((row) => toAnalyticsRunRow(row as Record<string, unknown>))
  const recorded = await getModelCallsForUser(db, userId)
  const byRun = new Map<string, ModelCall[]>()
  for (const call of recorded) {
    if (!call.runId) continue
    const list = byRun.get(call.runId)
    if (list) list.push(call)
    else byRun.set(call.runId, [call])
  }

  const execRuns = runs.filter((run) => run.kind === 'exec')
  const runCosts = execRuns.map((run) =>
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
  const costTotals = summarizeCosts(runCosts, days)
  const flags = flagCosts(runCosts, thresholdUsd)

  return NextResponse.json({
    guest: false,
    // `days` windows only the daily series (and daily cost); totals,
    // per-agent and step figures cover every fetched run. Say so in
    // the payload instead of letting a caller assume all figures are
    // windowed.
    windowDays: days,
    truncated: rows.length >= ROW_LIMIT,
    totals: summarizeRuns(runs),
    byAgent: summarizeByAgent(runs),
    daily: dailySeries(runs, days),
    slowestSteps: slowestSteps(runs),
    mostFailedSteps: mostFailedSteps(runs),
    cost: {
      estimated: true,
      ratesNote: RATES_NOTE,
      thresholdUsd: flags.thresholdUsd,
      totalEstimatedUsd: costTotals.totalEstimatedUsd,
      knownCostRuns: costTotals.knownCostRuns,
      unknownCostRuns: costTotals.unknownCostRuns,
      byAgent: costTotals.byAgent,
      daily: costTotals.daily,
      topRuns: flags.topRuns,
      flagged: flags.flagged,
    },
    // The 50 most recent runs with their REAL status — the raw stored
    // status plus the label, so a paused run reads "Paused" and a
    // running one "Running", never "Success" unless it succeeded.
    runs: runs.slice(0, RECENT_LIMIT).map((run) => {
      const label = labelForRunStatus(run.status)
      const cost = runCosts.find((c) => c.runId === run.id)
      return {
        id: run.id,
        agentId: run.agentId,
        agentName: run.agentName,
        kind: run.kind,
        status: run.status ?? null,
        label: label.label,
        lamp: label.lamp,
        durationMs: run.durationMs,
        provider: run.provider,
        model: run.model,
        estimatedCostUsd: cost?.estimatedCostUsd ?? null,
        tokensKnown: cost?.tokensKnown ?? false,
        createdAt: run.createdAt,
      }
    }),
  })
}

/**
 * POST /api/analytics/model-calls — record one model call.
 *
 * Login-only: a guest cannot record into anyone's cost history, and
 * a call for a run that is not the caller's is a 404, never a write
 * into another user's history. The body is validated by
 * `normalizeModelCallInput` (token counts optional — a call that did
 * not report them is recorded with nulls, so its cost stays honestly
 * unknown instead of being dropped or guessed).
 */
export async function POST(request: NextRequest) {
  const rl = await rateLimit(`analytics:write:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  const auth = await requireUser()
  if (auth instanceof NextResponse) return auth

  const body = await request.json().catch(() => null)
  const normalized = normalizeModelCallInput(body)
  if (!normalized.ok) return NextResponse.json({ error: normalized.error }, { status: 400 })
  const call = normalized.call

  // When the call names a run, the run must exist and belong to the
  // caller; otherwise the record would attach cost to a run the
  // caller cannot see. A call with no run is still recorded (the
  // caller may be reporting a one-off call), attributed to the agent
  // when one is named.
  let agentId = call.agentId
  if (call.runId) {
    if (!ObjectId.isValid(call.runId)) {
      return NextResponse.json({ error: 'Invalid run id.' }, { status: 400 })
    }
    const db = await getDb()
    const run = await db
      .collection('workflow_runs')
      .findOne({ _id: new ObjectId(call.runId), userId: auth.userId })
    if (!run) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
    if (!agentId && typeof run.agentId === 'string') agentId = run.agentId
  }
  // Lane D: a named agent must be the caller's own, run or no run —
  // otherwise cost history can be attributed to another user's agent.
  if (agentId) {
    if (!ObjectId.isValid(agentId)) {
      return NextResponse.json({ error: 'Invalid agent id.' }, { status: 400 })
    }
    const db = await getDb()
    const agent = await db
      .collection('agents')
      .findOne({ _id: new ObjectId(agentId) }, { projection: { userId: 1 } })
    if (agent && String(agent.userId) !== auth.userId) {
      return NextResponse.json({ error: 'Agent not found.' }, { status: 404 })
    }
  }

  try {
    const db = await getDb()
    const id = await recordModelCall(db, { ...call, userId: auth.userId, agentId })
    return NextResponse.json({ ok: true, id }, { status: 201 })
  } catch (error) {
    logError('[analytics] could not record model call:', error)
    return NextResponse.json({ error: 'Could not record the model call.' }, { status: 500 })
  }
}
