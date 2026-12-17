/**
 * POST /api/triggers/check — served from the /api/orchestrate catch-all
 * (next.config.ts rewrites the public URL there, so the Vercel Hobby
 * 12-function budget holds).
 *
 * Fires due schedules. This is the ONLY thing that fires schedules — a
 * schedule never fires by itself. The Vercel cron entry in `vercel.json`
 * calls this endpoint once a day (05:00 UTC, `0 5 * * *` in `vercel.json` —
 * Hobby Cron Jobs run at most once per day); a manual POST works the same way.
 *
 * Auth: when `CRON_SECRET` is set (Vercel sets it automatically for cron
 * jobs), the caller must send `Authorization: Bearer <CRON_SECRET>`.
 *
 * Fail-closed (AF-018): when `CRON_SECRET` is NOT set AND the server runs
 * in production (`NODE_ENV=production`), the endpoint refuses every call
 * with 401 — it never accepts unauthenticated calls in production. The
 * unset-secret manual-hit mode exists ONLY outside production, for local
 * development. Set CRON_SECRET in production so only the cron caller can
 * trigger runs (and so a missing secret is a loud setup error, not a
 * silent open endpoint).
 *
 * A schedule lives on the agent doc as `schedule: { cron, timezone }` and
 * only fires for active agents. Each due agent is fired at most once per
 * minute: `schedule.lastFiredAt` is stamped before the run, and a second
 * call inside the same minute skips it. A bad cron expression is reported
 * in the response and skipped — it never fails the whole sweep.
 *
 * Time-based resume of waiting executions IS done here: after the
 * schedules, rows in `waiting_executions` whose resume time has passed
 * are continued (see src/lib/execution/resume.ts). A failed resume is
 * reported in the response and never fails the whole sweep.
 *
 * Paused agents (Agent Controls, S3): a paused agent's due schedule is
 * skipped, never fired — no run is started, no LLM call is made, no
 * failed-run row is written, and `schedule.lastFiredAt` is not stamped.
 * The skip is recorded in the response's `skipped` list, so it is
 * silent-and-honest rather than an error. Agents with no status field
 * keep today's behaviour (skipped as not active).
 */

import { NextRequest, NextResponse } from 'next/server'

import { getDb } from '@/lib/mongo/mongo'
import { isAgentPaused } from '@/lib/agents/paused'
import type { Agent } from '@/lib/mongo/agent'
import { rateLimit, getClientIp } from '@/lib/rateLimit'
import { runWorkflow } from '@/lib/workflow/runWorkflow'
import { parseCron, dueSlotSince } from '@/lib/triggers/schedule'
import { listDueWaitingExecutions } from '@/lib/execution/waitStore'
import { resumeWaitingExecution, PausedResumeError } from '@/lib/execution/resume'
import { PAUSED_MESSAGE } from '@/lib/agents/paused'
import { itemsToText } from '@/lib/nodes/items'
import { deploymentAnswerText } from '@/lib/workflow/sourceVisibility'
import { recoverStaleJobs } from '@/lib/engine/queue'
import { processNextJob } from '@/lib/engine/worker'

export type ScheduleCheckResult = {
  checked: number
  fired: Array<{ agentId: string; agentName: string; ok: boolean; output?: string; error?: string }>
  skipped: Array<{ agentId: string; reason: string }>
  errors: Array<{ agentId: string; error: string }>
  resumed: Array<{ executionId: string; workflowId: string; status: string; output?: string }>
  queue: { recovered: number; processed: number; outcomes: string[]; remaining: number }
}

/** Most queue jobs one sweep will drain (the time budget usually bites first). */
export const QUEUE_DRAIN_MAX_JOBS = 25
/**
 * Sweep time budget for starting queue jobs: schedules and wait-resumes
 * already spent part of the 60s function limit, and one job can run
 * up to its own 50s cap — only start a job early enough that the
 * sweep itself stays honest about finishing.
 */
export const QUEUE_DRAIN_BUDGET_MS = 20_000

function minuteBucket(date: Date): string {
  return date.toISOString().slice(0, 16) // YYYY-MM-DDTHH:mm
}

export async function triggersCheckPost(request: NextRequest): Promise<Response> {
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret && process.env.NODE_ENV === 'production') {
    // Fail closed: an unset CRON_SECRET in production used to mean "accept
    // unauthenticated calls". That is now a setup error, refused loudly
    // before any schedule fires or any wait resumes.
    return NextResponse.json(
      { error: 'Scheduled checks are not set up on this server yet. The person who runs this server needs to set CRON_SECRET first.' },
      { status: 401 },
    )
  }
  if (cronSecret) {
    const header = request.headers.get('authorization') || ''
    if (header !== `Bearer ${cronSecret}`) {
      return NextResponse.json(
        { error: 'This endpoint only accepts calls from the scheduled cron job.' },
        { status: 401 },
      )
    }
  }

  let db
  try {
    db = await getDb()
  } catch {
    return NextResponse.json({ error: 'Database is not available' }, { status: 503 })
  }

  // Firing schedules runs real (and LLM-spending) work, so the sweep is
  // throttled (30/min). The Vercel cron calls once a day; manual hits
  // share the same bucket. Placed after the CRON_SECRET check above so the
  // legitimate cron caller is never throttled. No origin check: the cron
  // caller is not a browser and sends no Origin.
  const checkRl = await rateLimit(`triggers:check:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!checkRl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: checkRl.retryAfterMs }, { status: 429 })
  }

  const sweepStartedAt = Date.now()
  const now = new Date()
  const bucket = minuteBucket(now)
  const result: ScheduleCheckResult = { checked: 0, fired: [], skipped: [], errors: [], resumed: [], queue: { recovered: 0, processed: 0, outcomes: [], remaining: 0 } }

  const agents = await db
    .collection('agents')
    .find({ 'schedule.cron': { $exists: true } })
    .toArray()
  result.checked = agents.length

  for (const agent of agents) {
    const agentId = String(agent._id)
    const agentName = typeof agent.name === 'string' ? agent.name : agentId
    const schedule = agent.schedule as { cron?: unknown; timezone?: unknown; lastFiredAt?: unknown } | undefined
    const cronText = typeof schedule?.cron === 'string' ? schedule.cron : ''
    const timezone = typeof schedule?.timezone === 'string' && schedule.timezone.trim()
      ? schedule.timezone.trim()
      : undefined

    // Paused agents never fire: skipped honestly, not failed, and the
    // last-fired stamp is left untouched so nothing records a run.
    // Checked before the cron parse, so a paused agent with a broken
    // cron is still just skipped, never an error.
    if (isAgentPaused(agent as unknown as Agent)) {
      result.skipped.push({ agentId, reason: 'Agent is paused' })
      continue
    }

    if (agent.status !== 'active') {
      result.skipped.push({ agentId, reason: 'Workflow is not active' })
      continue
    }

    let cron
    try {
      cron = parseCron(cronText)
    } catch (error) {
      result.errors.push({
        agentId,
        error: error instanceof Error ? error.message : 'Invalid cron expression',
      })
      continue
    }

    // Catch-up due check: the production sweep runs once a day, so
    // exact-minute matching would never fire a 09:00 schedule. A slot
    // due since the last fire (or in the last 24h for a schedule that
    // has never fired) fires once, for the latest missed slot.
    const lastFiredRaw = schedule?.lastFiredAt
    const lastFired =
      lastFiredRaw instanceof Date
        ? lastFiredRaw
        : typeof lastFiredRaw === 'string' && !Number.isNaN(Date.parse(lastFiredRaw))
          ? new Date(lastFiredRaw)
          : null
    if (lastFired && minuteBucket(lastFired) === bucket) {
      result.skipped.push({ agentId, reason: 'Already fired this minute' })
      continue
    }
    let slot: Date | null = null
    try {
      const setAtRaw = (schedule as { setAt?: unknown } | undefined)?.setAt
      const setAt =
        setAtRaw instanceof Date ? setAtRaw
        : typeof setAtRaw === 'string' && !Number.isNaN(Date.parse(setAtRaw)) ? new Date(setAtRaw)
        : agent.createdAt instanceof Date ? agent.createdAt
        : null
      const since = lastFired ?? setAt ?? new Date(now.getTime() - 24 * 60 * 60 * 1000)
      slot = dueSlotSince(cron, since, now, timezone)
    } catch (error) {
      result.errors.push({
        agentId,
        error: error instanceof Error ? error.message : 'Schedule could not be evaluated',
      })
      continue
    }
    if (!slot) {
      result.skipped.push({ agentId, reason: 'Not due' })
      continue
    }

    // Atomic claim: stamp lastFiredAt only if it is still older than
    // this minute. Two concurrent sweeps cannot both fire — the loser
    // matches 0 documents and skips. A failed stamp is a skip, never a
    // fire-anyway (that was a duplicate-run path).
    const minuteStart = new Date(now.getTime())
    minuteStart.setUTCSeconds(0, 0)
    let claimed = false
    try {
      const claim = await db.collection('agents').updateOne(
        {
          _id: agent._id,
          $or: [
            { 'schedule.lastFiredAt': { $exists: false } },
            { 'schedule.lastFiredAt': { $lt: minuteStart } },
            // Legacy string stamps never match a Date comparison.
            { 'schedule.lastFiredAt': { $type: 'string' } },
          ],
        },
        { $set: { 'schedule.lastFiredAt': now } },
      )
      claimed = claim.modifiedCount > 0
    } catch {
      claimed = false
    }
    if (!claimed) {
      result.skipped.push({ agentId, reason: 'Already fired this minute' })
      continue
    }

    try {
      const run = await runWorkflow({
        db,
        userId: String(agent.userId),
        agentId,
        input: `Scheduled run at ${now.toISOString()}`,
      })
      result.fired.push({
        agentId,
        agentName,
        ok: run.ok,
        // Sources by mode: a schedule firing is deployment — the
        // sweep's answer is clean; the run record keeps sources.
        output: run.ok ? deploymentAnswerText(run.output, run.sources) : undefined,
        error: run.ok ? undefined : run.error || 'Workflow run failed',
      })
    } catch (error) {
      result.fired.push({
        agentId,
        agentName,
        ok: false,
        error: error instanceof Error ? error.message : 'Workflow run failed',
      })
    }
  }

  // ── Time-based Wait resumes ────────────────────────────────────────
  // Rows whose resume time passed are continued, oldest first. Each
  // resume deletes its waiting row before running, so a second sweep in
  // the same minute cannot resume it twice. A failed resume is reported
  // and never fails the sweep.
  const due = await listDueWaitingExecutions(db, now)
  for (const waiting of due) {
    try {
      const resumed = await resumeWaitingExecution(waiting)
      result.resumed.push({
        executionId: waiting.executionId,
        workflowId: waiting.workflowId,
        status: resumed.status,
        output: deploymentAnswerText(itemsToText(resumed.output)),
      })
    } catch (error) {
      // Pause holds waiting runs too (Job 8, R4): a held run is
      // skipped honestly — not resumed, not an error — and its row
      // survives (resumeWaitingExecution throws before deleting it).
      if (error instanceof PausedResumeError) {
        result.skipped.push({ agentId: waiting.workflowId, reason: PAUSED_MESSAGE })
        continue
      }
      result.errors.push({
        agentId: waiting.workflowId,
        error: error instanceof Error ? error.message : 'Wait resume failed',
      })
    }
  }

  // ── Durable queue drain ──────────────────────────────────────────
  // Nothing else in the deployment runs the worker: an async execute
  // used to enqueue into a queue nobody processed. The sweep recovers
  // stale leases and drains within a time budget (Lane B): the old
  // hard cap of 5 jobs per daily sweep starved a backlog for days.
  // Now it processes up to QUEUE_DRAIN_MAX_JOBS jobs while the sweep
  // is inside its budget — the budget is checked BEFORE each job (a
  // job already running cannot be interrupted, and each job is a full
  // run with its own 50s cap), so the sweep never starts work it
  // cannot finish inside the 60s function limit. `remaining` reports
  // the honest backlog left for the next sweep.
  try {
    const recovered = await recoverStaleJobs({ now }, db)
    result.queue.recovered = recovered.requeued + recovered.completed
    const drainDeadline = sweepStartedAt + QUEUE_DRAIN_BUDGET_MS
    for (let i = 0; i < QUEUE_DRAIN_MAX_JOBS; i++) {
      if (Date.now() >= drainDeadline) break
      const outcome = await processNextJob('triggers-check', {}, db)
      if (!outcome.processed) break
      result.queue.processed += 1
      result.queue.outcomes.push(outcome.outcome)
    }
    result.queue.remaining = await db
      .collection('execution_queue')
      .countDocuments({ status: 'queued' })
      .catch(() => 0)
  } catch (error) {
    result.errors.push({
      agentId: '',
      error: error instanceof Error ? `Queue drain failed: ${error.message}` : 'Queue drain failed',
    })
  }

  return NextResponse.json(result)
}
