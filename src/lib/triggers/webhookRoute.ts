/**
 * POST /api/webhooks/[workflowId]/[mode] — served from the
 * /api/orchestrate catch-all (next.config.ts rewrites the public URL
 * there, so the Vercel Hobby 12-function budget holds).
 *
 * The webhook entry point.
 * The webhook entry point. The URL plus its per-workflow token is the
 * secret — no session is needed to call it, so treat a production URL
 * like a password. Test URLs carry the registration's secret as
 * `?token=`; production URLs carry the agent's `webhookSecret` the same
 * way when one exists (see `webhooks.ts`).
 *
 * Test vs production:
 *   - `test` fires only when a test registration exists in the
 *     `webhook_registrations` collection (created by the owner while
 *     listening for a test call). Otherwise 404.
 *   - `production` fires only when the agent is active. Otherwise 403.
 *
 * Paused agents (Agent Controls, S3): in either mode, a message for a
 * paused agent is refused with the plain-words "This agent is paused."
 * (403) — the workflow does not run, no LLM call is made, and the
 * last-received bookkeeping is not touched. The token/secret checks
 * still run FIRST, so an invalid token answers exactly as before
 * (404) and never leaks the pause state to an unauthenticated caller.
 *
 * Both run the workflow for real through the existing `runWorkflow`
 * (string path). The reply is the run output as JSON — unless the
 * workflow's graph contains a Respond To Webhook node, in which case that
 * node's status, body and headers shape the reply. (The string executor
 * cannot execute that node type — Lane H wires it into the item executor —
 * so the route reads its config from the graph rather than from the run.)
 *
 * Bodies: a JSON body becomes the workflow input as a JSON string; any
 * other body is used as plain text. Inputs are capped at 8,000 characters.
 *
 * Last received (T2): after the token check passes, the receipt is noted
 * on the agent doc as `webhookLastReceivedAt` (Date) plus a plain-words
 * `webhookLastReceivedSummary` (max 200 chars, shape only — never the
 * token, never a secret, never payload values), so the UI can show a
 * "last received" line. The note is best-effort: if storing it fails,
 * the webhook still runs.
 */

import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import { ObjectId, type Db } from 'mongodb'

import { isAgentPaused } from '@/lib/agents/paused'
import type { Agent } from '@/lib/mongo/agent'
import { rateLimit, getClientIp } from '@/lib/rateLimit'
import { MAX_INPUT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { getDb } from '@/lib/mongo/mongo'
import { runWorkflow, loadRunnableAgent } from '@/lib/workflow/runWorkflow'
import {
  getWebhookRegistration,
  webhookTokenMatches,
  type WebhookMode,
} from '@/lib/triggers/webhooks'
import { resolveWebhookResponse } from '@/lib/triggers/respond'
import {
  deploymentAnswerText,
  sanitizeTraceForDeployment,
} from '@/lib/workflow/sourceVisibility'

async function readInput(request: NextRequest): Promise<{ input: string } | { error: string; status: number }> {
  const contentType = request.headers.get('content-type') || ''
  if (contentType.includes('application/json')) {
    const text = await request.text().catch(() => '')
    if (!text.trim()) return { input: '' }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      // Malformed JSON used to become an empty input and run anyway.
      return { error: 'Request body is not valid JSON.', status: 400 }
    }
    if (body === null || body === undefined) return { input: '' }
    return { input: typeof body === 'string' ? body : JSON.stringify(body) }
  }
  const text = await request.text().catch(() => '')
  return { input: text }
}

/**
 * Plain-words summary of a received webhook message, for the agent's
 * "last received" line (T2). Shape only, never values: a payload may
 * carry passwords or tokens, so the summary names the kind of message
 * and its top-level field names, never what was inside them. The token
 * is never read here. Capped at 200 characters.
 */
export function buildWebhookReceivedSummary(input: string): string {
  const length = input.length
  let summary: string
  if (!input.trim()) {
    summary = 'Received an empty message.'
  } else {
    let parsed: unknown = undefined
    let isJson = false
    try {
      parsed = JSON.parse(input)
      isJson = true
    } catch {
      isJson = false
    }
    if (isJson && Array.isArray(parsed)) {
      summary = `Received a list with ${parsed.length} item${parsed.length === 1 ? '' : 's'} (${length} characters).`
    } else if (isJson && parsed !== null && typeof parsed === 'object') {
      const keys = Object.keys(parsed as Record<string, unknown>)
        .map((k) => (/^[A-Za-z0-9 _-]{1,30}$/.test(k) ? k : 'a field'))
        .slice(0, 4)
      summary =
        keys.length > 0
          ? `Received a message with fields: ${keys.join(', ')} (${length} characters).`
          : `Received a message (${length} characters).`
    } else if (isJson) {
      summary = `Received a short message (${length} characters).`
    } else {
      summary = `Received a plain-text message (${length} characters).`
    }
  }
  return summary.slice(0, 200)
}

/**
 * Note a received webhook on the agent doc. Best-effort: a failure here
 * must never break the webhook itself, so errors are swallowed.
 */
async function recordWebhookReceipt(db: Db, workflowId: string, input: string): Promise<void> {
  try {
    await db.collection('agents').updateOne(
      { _id: new ObjectId(workflowId) },
      {
        $set: {
          webhookLastReceivedAt: new Date(),
          webhookLastReceivedSummary: buildWebhookReceivedSummary(input),
        },
      },
    )
  } catch {
    // Receipt note failed — the webhook run itself is unaffected.
  }
}

export async function webhookPost(
  request: NextRequest,
  workflowId: string,
  mode: string,
): Promise<Response> {
  if (!ObjectId.isValid(workflowId)) {
    return NextResponse.json({ error: 'workflowId must be a valid id' }, { status: 400 })
  }
  if (mode !== 'test' && mode !== 'production') {
    return NextResponse.json(
      { error: "mode must be 'test' or 'production'" },
      { status: 400 },
    )
  }
  const webhookMode = mode as WebhookMode

  const ip = getClientIp(request)
  const rl = await rateLimit(`webhook:${workflowId}:${ip}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfterMs: rl.retryAfterMs },
      { status: 429 },
    )
  }

  const read = await readInput(request)
  if ('error' in read) return NextResponse.json({ error: read.error }, { status: read.status })
  if (isTooLong(read.input, MAX_INPUT_CHARS)) {
    const err = lengthError('input', MAX_INPUT_CHARS)
    return NextResponse.json({ error: err.error }, { status: err.status })
  }

  let db
  try {
    db = await getDb()
  } catch {
    return NextResponse.json({ error: 'Database is not available' }, { status: 503 })
  }

  let userId: string
  if (webhookMode === 'test') {
    const registration = await getWebhookRegistration(db, workflowId, 'test')
    // Unknown workflow, missing registration, or wrong token all answer the
    // same 404: a caller must not learn which of the three failed. (C-6:
    // the test URL carries the registration's secret as ?token=, checked in
    // constant time.)
    if (!registration) {
      return NextResponse.json(
        { error: 'No test webhook is listening for this workflow. Register a test webhook first, then call the test URL.' },
        { status: 404 },
      )
    }
    if (!webhookTokenMatches(new URL(request.url).searchParams.get('token'), registration.secret)) {
      return NextResponse.json(
        { error: 'No test webhook is listening for this workflow. Register a test webhook first, then call the test URL.' },
        { status: 404 },
      )
    }
    // Paused agents do not run, in test mode either — checked only
    // after the token passed, so a wrong token still answers 404
    // above and never learns the agent is paused. A missing agent doc
    // falls through to the run below, exactly as today.
    const testAgent = await db.collection('agents').findOne({ _id: new ObjectId(workflowId) })
    if (testAgent && isAgentPaused(testAgent as unknown as Agent)) {
      return NextResponse.json({ error: 'This agent is paused.' }, { status: 403 })
    }
    userId = registration.userId
  } else {
    const agent = await db.collection('agents').findOne({ _id: new ObjectId(workflowId) })
    if (!agent) return NextResponse.json({ error: 'Workflow not found' }, { status: 404 })
    // C-6: when the agent carries a webhookSecret (minted at creation),
    // the production URL must carry it as ?token= — checked in constant
    // time, wrong token answers the same 404 as an unknown workflow.
    // Agents created before the secret existed keep the old secret-URL
    // model (workflow id + active status) until a secret is minted for them.
    const secret = typeof agent.webhookSecret === 'string' ? agent.webhookSecret : undefined
    if (secret && !webhookTokenMatches(new URL(request.url).searchParams.get('token'), secret)) {
      return NextResponse.json({ error: 'Workflow not found' }, { status: 404 })
    }
    // Paused agents do not run — checked after the token above, so a
    // wrong token still answers 404 and never learns the agent is
    // paused. Refused before the receipt is noted and before the run,
    // so a paused agent records no successful receipt and burns no LLM.
    if (isAgentPaused(agent as unknown as Agent)) {
      return NextResponse.json({ error: 'This agent is paused.' }, { status: 403 })
    }
    if (agent.status !== 'active') {
      return NextResponse.json(
        { error: 'This workflow is not active. Deploy it first — production webhooks only fire for active workflows.' },
        { status: 403 },
      )
    }
    userId = String(agent.userId)
  }

  // Duplicate delivery: providers retry webhooks, and a retry must not
  // re-run side effects. When the caller sends an idempotency/event id
  // header, claim it once; a repeat answers 200 duplicate without
  // running. (No header = no dedupe possible; the run proceeds.)
  const deliveryId =
    request.headers.get('idempotency-key') ||
    request.headers.get('x-event-id') ||
    request.headers.get('x-delivery-id') ||
    request.headers.get('x-github-delivery')
  if (deliveryId) {
    const claimKey = `${workflowId}:${webhookMode}:${deliveryId.slice(0, 200)}`
    try {
      await db.collection('webhook_deliveries').createIndex({ claimKey: 1 }, { unique: true })
    } catch { /* index exists or fake store */ }
    const seen = await db.collection('webhook_deliveries').findOne({ claimKey })
    if (seen) {
      return NextResponse.json({ executed: false, duplicate: true, agentId: workflowId })
    }
    try {
      await db.collection('webhook_deliveries').insertOne({
        claimKey, workflowId, mode: webhookMode, createdAt: new Date(),
      })
    } catch {
      return NextResponse.json({ executed: false, duplicate: true, agentId: workflowId })
    }
  }

  // T2: note the receipt on the agent doc for the "last received" line.
  // Runs after the token check above, so only genuine receipts are noted.
  await recordWebhookReceipt(db, workflowId, read.input)

  // The graph, for Respond To Webhook shaping (the run itself re-loads it).
  const loaded = await loadRunnableAgent(db, userId, workflowId)
  const graph = 'error' in loaded ? null : loaded.graph

  let result
  try {
    result = await runWorkflow({ db, userId, agentId: workflowId, input: read.input })
  } catch (error) {
    // The webhook caller is unauthenticated (merge round): only a
    // deliberate 4xx refusal (agent not found, paused, …) echoes its
    // plain message. Anything else — including a thrown status
    // outside 400-499 — is a generic 500; the raw error is logged
    // scrubbed, never returned.
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const message = error instanceof Error ? error.message : 'Workflow run failed'
      return NextResponse.json({ error: message }, { status })
    }
    logError('webhook run', error)
    return NextResponse.json({ error: 'Workflow run failed. Try again.' }, { status: 500 })
  }

  if (!result.ok) {
    return NextResponse.json(
      {
        executed: false,
        agentId: result.agentId,
        agentName: result.agentName,
        // Sources by mode: a webhook caller is an end user — clean
        // answer, sanitized trace, no source fields (the owner's run
        // record keeps them).
        output: deploymentAnswerText(result.output, result.sources),
        // Generic to the unauthenticated caller; the real failure is
        // on the run record for the owner (merge round).
        error: 'Workflow run failed',
        trace: sanitizeTraceForDeployment(
          result.trace as Array<Record<string, unknown>> | undefined,
          result.sources,
        ),
        deployed: result.deployed,
      },
      { status: 500 },
    )
  }

  // Shape only when a Respond node actually ran ok in this run — a
  // node sitting on an untaken branch must not fabricate the reply.
  const respondRan = (result.trace ?? []).some(
    (step) => step.type === 'respondToWebhook' && step.ok,
  )
  // Sources by mode: the clean answer is what gets shaped and sent —
  // a Respond body built from the run output inherits the scrub, and
  // a configured body is scrubbed the same way before it leaves.
  const cleanOutput = deploymentAnswerText(result.output, result.sources)
  const shaped = respondRan ? resolveWebhookResponse(graph, cleanOutput) : null
  if (shaped) {
    return new NextResponse(deploymentAnswerText(shaped.body, result.sources), {
      status: shaped.status,
      headers: shaped.headers,
    })
  }

  return NextResponse.json({
    executed: true,
    agentId: result.agentId,
    agentName: result.agentName,
    output: cleanOutput,
    model: result.model,
    provider: result.provider,
    trace: sanitizeTraceForDeployment(
      result.trace as Array<Record<string, unknown>> | undefined,
      result.sources,
    ),
    deployed: result.deployed,
  })
}
