import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import { ObjectId, type Db } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { mapRunStatus } from '@/lib/runs/status'
import { normalizeStoredSteps, scrubStepText } from '@/lib/mongo/workflowRun'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { getOptionalAuth, loginRequiredResponse, requireAuth } from '@/lib/auth/session'

/**
 * Execution history — the data behind Monitoring & Control.
 *
 * Every run the sandbox (or any caller) reports is written here so the
 * analytics page can show measured numbers instead of stating that runs are
 * not recorded. Reads are limited to the caller's own workspace, and both
 * input and output are truncated: this is a monitoring log, not a transcript
 * store, so a runaway prompt cannot bloat the collection.
 */

/** 50 is enough for the dashboard table; the summary covers everything. */
const RECENT_LIMIT = 50
const MAX_INPUT_CHARS = 2_000
const MAX_OUTPUT_CHARS = 4_000
const MAX_STEP_SUMMARY_CHARS = 500
/** Matches Lane A's stored bound (MAX_STEP_ERROR_CHARS = 500 in workflowRun.ts). */
const MAX_STEP_ERROR_CHARS = 500

/**
 * One executed step, as the run history and the run-summary chat show it.
 *
 * Stored shape (Lane A, contract S1): `{ name, type, status, summary,
 * durationMs, error }` with status ok/failed/skipped. The in-memory
 * executor trace (`TraceStep`: `ok` boolean + `summary`) is accepted too,
 * so rows written before Lane A lands — or by any other writer — still
 * normalise instead of breaking the read. The stored field is `steps`;
 * `nodeResults` / `trace` are accepted as fallbacks for the same reason.
 * `error` carries a failure reason only — step failures already carry
 * last-4 only (FFU B-M4); no key material is ever rendered from here.
 */
export type RunStep = {
  name: string
  type: string
  status: 'ok' | 'failed' | 'skipped'
  summary: string
  durationMs: number
  error: string | null
  /**
   * Agent-to-agent (Job 3, Phase 1): the agent this step asked, with
   * the child run id — rendered by the analytics step breakdown as
   * "Asked <agentName>" with a link to the child run. Absent on older
   * rows and on steps that asked nobody.
   */
  askedAgent?: { agentId: string; agentName: string; runId: string; question?: string }
}

/**
 * Agent-to-agent (Job 3, Phase 1): validate the asked-agent link the
 * same way toStoredSteps does — all three parts present as non-empty
 * strings, ids clipped, scrubbed; otherwise dropped, never stored.
 */
function normalizeAskedAgent(value: unknown): RunStep['askedAgent'] {
  if (!value || typeof value !== 'object') return undefined
  const a = value as Record<string, unknown>
  const agentId = typeof a.agentId === 'string' ? scrubStepText(a.agentId).slice(0, 120).trim() : ''
  const agentName = typeof a.agentName === 'string' ? scrubStepText(a.agentName).slice(0, 120).trim() : ''
  const runId = typeof a.runId === 'string' ? scrubStepText(a.runId).trim() : ''
  if (!agentId || !agentName || !runId) return undefined
  const question = typeof a.question === 'string' ? scrubStepText(a.question).slice(0, 500).trim() : ''
  return { agentId, agentName, runId, ...(question ? { question } : {}) }
}

export function normalizeRunSteps(value: unknown): RunStep[] {
  if (!Array.isArray(value)) return []
  return value.map((raw) => {
    const step = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const statusRaw = typeof step.status === 'string' ? step.status.toLowerCase() : null
    const status: RunStep['status'] =
      statusRaw === 'failed' || statusRaw === 'fail' || statusRaw === 'error'
        ? 'failed'
        : statusRaw === 'skipped' || statusRaw === 'skip'
          ? 'skipped'
          : statusRaw === 'ok' || statusRaw === 'success' || statusRaw === 'completed'
            ? 'ok'
            : step.ok === false
              ? 'failed'
              : 'ok'
    const summary =
      typeof step.summary === 'string'
        ? step.summary
        : typeof step.output === 'string'
          ? step.output
          : ''
    const error =
      typeof step.error === 'string'
        ? step.error
        : typeof step.failureReason === 'string'
          ? step.failureReason
          : typeof step.reason === 'string'
            ? step.reason
            : null
    const askedAgent = normalizeAskedAgent(step.askedAgent)
    return {
      name:
        typeof step.name === 'string' && step.name
          ? step.name
          : typeof step.nodeId === 'string' && step.nodeId
            ? step.nodeId
            : 'step',
      type: typeof step.type === 'string' ? step.type : '',
      status,
      summary: summary.slice(0, MAX_STEP_SUMMARY_CHARS),
      durationMs: Number.isFinite(Number(step.durationMs))
        ? Math.max(0, Math.round(Number(step.durationMs)))
        : 0,
      error: error ? error.slice(0, MAX_STEP_ERROR_CHARS) : null,
      ...(askedAgent ? { askedAgent } : {}),
    }
  })
}

/** Stored steps under any accepted field name; old rows have none → []. */
export function readStoredSteps(row: Record<string, unknown>): RunStep[] {
  return normalizeRunSteps(row.steps ?? row.nodeResults ?? row.trace)
}

let runsIndex: Promise<unknown> | null = null

/** Newest-first reads are the only access pattern; index them once per warm instance. */
function ensureRunsIndex(db: Db): Promise<unknown> {
  if (!runsIndex) {
    runsIndex = db
      .collection('workflow_runs')
      .createIndex({ userId: 1, createdAt: -1 })
      .catch(() => null)
  }
  return runsIndex
}

/**
 * Returns the user id, or a ready-made 401. Handlers here are two lines each,
 * so the session check is factored rather than pasted into every export.
 */
async function requireUser(): Promise<{ userId: string } | NextResponse> {
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return auth
  return { userId: auth.userId }
}

function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

type RunSummary = {
  total: number
  sessions: number
  succeeded: number
  failed: number
  avgDurationMs: number | null
  lastRunAt: string | null
}

function emptySummary(): RunSummary & { inProgress: number; cancelled: number } {
  return {
    total: 0,
    sessions: 0,
    succeeded: 0,
    failed: 0,
    inProgress: 0,
    cancelled: 0,
    avgDurationMs: null,
    lastRunAt: null,
  }
}


/** GET /api/agents/runs — recent executions plus measured totals for the workspace.
 *  With a per-agent context (GET /api/agents/[id]/runs, routed here by
 *  the agents dispatcher), the same feed filtered to one agent: the agent
 *  must exist and belong to the caller (404 otherwise), a bad id is a
 *  400, and the summary covers only that agent's rows. */
export async function GET(
  request: NextRequest,
  ctx?: { params?: Promise<{ id?: string }> },
) {
  // Rate limit (Lane A3, D1 remainder): reads 60/min per client IP.
  const runsRl = await rateLimit(`agents:runs:read:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!runsRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: runsRl.retryAfterMs }, { status: 429 })
  }
  // Guest mode: a guest has no run history — empty runs and an empty
  // summary, never another user's runs. (POST below stays login-only via
  // requireAuth, which answers 401 with the guest login line.)
  const optional = await getOptionalAuth()
  // Database/config fault during verification: plain 503, never 401/guest.
  if (optional instanceof NextResponse) return optional
  if (optional === 'invalid') return loginRequiredResponse()
  if (optional === 'guest') return NextResponse.json({ runs: [], summary: emptySummary() })

  const auth = { userId: optional.userId }

  const db = await getDb()
  await ensureRunsIndex(db)

  // All-working (Lane C): per-agent history. The id rides the dispatch
  // context only for /api/agents/[id]/runs; the workspace-wide feed
  // passes no context and is unchanged.
  let agentFilter: string | null = null
  if (ctx?.params) {
    const params = await ctx.params
    if (typeof params?.id === 'string' && params.id) agentFilter = params.id
  }
  if (agentFilter !== null) {
    if (!ObjectId.isValid(agentFilter)) {
      return NextResponse.json({ error: 'Invalid agent ID' }, { status: 400 })
    }
    const agent = await db
      .collection('agents')
      .findOne({ _id: new ObjectId(agentFilter), userId: auth.userId })
    if (!agent) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const match: Record<string, unknown> = { userId: auth.userId }
  if (agentFilter !== null) match.agentId = agentFilter

  // The summary is auxiliary: if its aggregation fails, the run list must
  // still come back with an empty summary rather than failing the whole
  // read (the analytics page already treats this fetch as best-effort).
  // This also keeps the read working against stores whose aggregate is
  // unavailable — the rows below are the part that must never be lost.
  let summaryRows: Array<Record<string, unknown>> = []
  let summaryFailed = false
  try {
    const grouped = await db
      .collection('workflow_runs')
      .aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            sessions: { $sum: { $cond: [{ $eq: ['$kind', 'session'] }, 1, 0] } },
            succeeded: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$kind', 'exec'] },
                      { $in: ['$status', ['success', 'completed']] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            failed: {
              $sum: {
                $cond: [
                  { $and: [{ $eq: ['$kind', 'exec'] }, { $eq: ['$status', 'failed'] }] },
                  1,
                  0,
                ],
              },
            },
            inProgress: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$kind', 'exec'] },
                      { $in: ['$status', ['running', 'paused', 'queued']] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            cancelled: {
              $sum: {
                $cond: [
                  { $and: [{ $eq: ['$kind', 'exec'] }, { $eq: ['$status', 'cancelled'] }] },
                  1,
                  0,
                ],
              },
            },
            // $avg skips nulls, so saved sessions do not drag the mean to 0.
            avgDurationMs: {
              $avg: { $cond: [{ $eq: ['$kind', 'exec'] }, '$durationMs', null] },
            },
            lastRunAt: { $max: '$createdAt' },
          },
        },
      ])
      .toArray()
    summaryRows = grouped as Array<Record<string, unknown>>
  } catch (error) {
    // Lane D: a failed aggregation must not present fake zero totals.
    // Fall back to real countDocuments totals (avgDurationMs stays
    // null = not measured); only if that also fails is the summary
    // null + summaryUnavailable.
    logError('[agents/runs] summary aggregation failed, counting instead:', error)
    try {
      const coll = db.collection('workflow_runs')
      const [total, sessions, succeeded, failed, inProgress, cancelled] = await Promise.all([
        coll.countDocuments(match),
        coll.countDocuments({ ...match, kind: 'session' }),
        coll.countDocuments({ ...match, kind: 'exec', status: { $in: ['success', 'completed'] } }),
        coll.countDocuments({ ...match, kind: 'exec', status: 'failed' }),
        coll.countDocuments({ ...match, kind: 'exec', status: { $in: ['running', 'paused', 'queued'] } }),
        coll.countDocuments({ ...match, kind: 'exec', status: 'cancelled' }),
      ])
      summaryRows = [{ total, sessions, succeeded, failed, inProgress, cancelled, avgDurationMs: null, lastRunAt: null }]
    } catch (countError) {
      logError('[agents/runs] summary counting failed:', countError)
      summaryRows = []
      summaryFailed = true
    }
  }

  const rows = await db
    .collection('workflow_runs')
    .find(match)
    .sort({ createdAt: -1 })
    .limit(RECENT_LIMIT)
    .toArray()

  const grouped = summaryRows[0]
  const summary: (RunSummary & { inProgress: number; cancelled: number }) | null = summaryFailed
    ? null
    : grouped
    ? {
        total: Number(grouped.total) || 0,
        sessions: Number(grouped.sessions) || 0,
        succeeded: Number(grouped.succeeded) || 0,
        failed: Number(grouped.failed) || 0,
        inProgress: Number(grouped.inProgress) || 0,
        cancelled: Number(grouped.cancelled) || 0,
        avgDurationMs:
          typeof grouped.avgDurationMs === 'number' ? Math.round(grouped.avgDurationMs) : null,
        lastRunAt: grouped.lastRunAt ? new Date(String(grouped.lastRunAt)).toISOString() : null,
        }
      : emptySummary()

  return NextResponse.json({
    ...(summaryFailed ? { summaryUnavailable: true } : {}),
    runs: rows.map((row) => ({
      id: String(row._id),
      kind: row.kind === 'session' ? 'session' : 'exec',
      agentId: typeof row.agentId === 'string' ? row.agentId : null,
      agentName: typeof row.agentName === 'string' ? row.agentName : null,
      status: mapRunStatus(row.status),
      input: clip(row.input, 500),
      output: clip(row.output, MAX_OUTPUT_CHARS),
      sourceCount: Number(row.sourceCount) || 0,
      durationMs: Number(row.durationMs) || 0,
      provider: typeof row.provider === 'string' ? row.provider : null,
      model: typeof row.model === 'string' ? row.model : null,
      error: typeof row.error === 'string' ? row.error : null,
      // All-working (Lane C): the run's own flags, as stored. `test` is
      // always a boolean (a row without the flag was not a test run).
      // `deployed` is present only when the run's writer recorded it:
      // the string-executor paths store it, the item executor does not
      // (its rows carry no deployed flag — a recorded limit, not a
      // reshaped row), so an absent field means "not recorded", never
      // "ran the draft".
      test: row.test === true,
      ...(typeof row.deployed === 'boolean' ? { deployed: row.deployed } : {}),
      // Steps in stored order; old rows without step data return an empty
      // array, never an error (contract S1 additive-fields rule).
      steps: readStoredSteps(row),
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    })),
    summary,
  })
}

/**
 * POST /api/agents/runs — record one execution.
 *
 * A failed record answers 500 { ok: false } (Lane D): the run itself
 * already happened, but claiming 201 for a row that was never written
 * is a fake success. Callers that treat recording as best-effort can
 * ignore the status; the ok flag stays truthful either way.
 */
export async function POST(request: NextRequest) {
  // Rate limit (Lane A3, D1 remainder): writes 30/min per client IP.
  const recRl = await rateLimit(`agents:runs:write:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!recRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: recRl.retryAfterMs }, { status: 429 })
  }
  const auth = await requireUser()
  if (auth instanceof NextResponse) return auth

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  // Lane D: kind/status are recorded facts — an unknown value must not
  // silently become 'exec'/'success' (a fabricated successful run).
  if (body.kind !== undefined && body.kind !== 'session' && body.kind !== 'exec') {
    return NextResponse.json({ error: 'kind must be "session" or "exec".' }, { status: 400 })
  }
  const kind = body.kind === 'session' ? 'session' : 'exec'
  const RUN_STATUSES = ['failed', 'success', 'completed', 'cancelled', 'running', 'paused', 'queued']
  if (typeof body.status !== 'string' || !RUN_STATUSES.includes(body.status)) {
    return NextResponse.json(
      { error: `status is required and must be one of: ${RUN_STATUSES.join(', ')}.` },
      { status: 400 },
    )
  }
  const status = body.status
  const input = clip(body.input, MAX_INPUT_CHARS)
  const output = clip(body.output, MAX_OUTPUT_CHARS)

  if (!input && !output) {
    return NextResponse.json(
      { error: 'A run must record an input or an output.' },
      { status: 400 },
    )
  }

  // A run is attributed to an agent: the agent must exist and belong to
  // the caller, or the run is not recorded. Without this check any
  // authenticated user could write runs into another user's agent history.
  // Lane D: an invalid-format agentId used to skip the ownership check
  // and be stored verbatim; agentName was caller-supplied. Now the id
  // must be a real owned agent and the name comes from that agent.
  let ownedAgentName: string | null = null
  if (body.agentId !== undefined && body.agentId !== null && body.agentId !== '') {
    if (typeof body.agentId !== 'string' || !ObjectId.isValid(body.agentId)) {
      return NextResponse.json({ error: 'agentId must be a valid agent id.' }, { status: 400 })
    }
    const db = await getDb()
    const agent = await db
      .collection('agents')
      .findOne({ _id: new ObjectId(body.agentId), userId: auth.userId })
    if (!agent) {
      return NextResponse.json({ error: 'Agent not found.' }, { status: 404 })
    }
    ownedAgentName = typeof agent.name === 'string' ? clip(agent.name, 120) : null
  }

  const durationMs =
    kind === 'exec' && Number.isFinite(Number(body.durationMs))
      ? Math.min(86_400_000, Math.max(0, Math.round(Number(body.durationMs))))
      : 0

  // Run-step-summary (Lane A, S1+S4): an optional per-step list from the
  // caller, stored trimmed (500 chars/step, 200 steps max) and scrubbed
  // of key-shaped tokens. Absent or empty after normalisation → the
  // field is omitted, exactly like rows written before steps existed.
  const steps = normalizeStoredSteps(body.steps)

  const record = {
    userId: auth.userId,
    kind,
    agentId: typeof body.agentId === 'string' && body.agentId ? body.agentId : null,
    agentName: ownedAgentName,
    status,
    input,
    output,
    sourceCount: Number.isFinite(Number(body.sourceCount))
      ? Math.min(10_000, Math.max(0, Math.round(Number(body.sourceCount))))
      : 0,
    durationMs,
    provider: typeof body.provider === 'string' ? clip(body.provider, 60) : null,
    model: typeof body.model === 'string' ? clip(body.model, 120) : null,
    error: status === 'failed' && body.error ? clip(body.error, 400) : null,
    ...(steps.length > 0 ? { steps } : {}),
    createdAt: new Date(),
  }

  try {
    const db = await getDb()
    await ensureRunsIndex(db)
    const result = await db.collection('workflow_runs').insertOne(record)
    return NextResponse.json(
      { ok: true, id: String(result.insertedId) },
      { status: 201 },
    )
  } catch (error) {
    logError('[agents/runs] could not record run:', error)
    return NextResponse.json({ ok: false, error: 'The run could not be recorded.' }, { status: 500 })
  }
}
