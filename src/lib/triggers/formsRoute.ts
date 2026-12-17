/**
 * /api/forms/[workflowId] — served from the /api/orchestrate catch-all
 * (next.config.ts rewrites the public URL there, so the Vercel Hobby
 * 12-function budget holds).
 *
 * GET  — the form definition (fields, title) as JSON, for the hosted form
 *        page and for API clients. A GET never starts a run, so a paused
 *        agent's form still renders — only the submission is refused.
 * POST — a form submission. Runs the workflow for real through
 *        `runFormSubmission` and shows the result — unless the agent is
 *        paused (Agent Controls, S3), in which case the submission is
 *        refused with the plain-words "This agent is paused." and the
 *        workflow does not run.
 *
 * Bodies: JSON (`{ field: value }`) or a browser form post
 * (`application/x-www-form-urlencoded`). A browser form post gets a plain
 * HTML result page back; a JSON call gets JSON. The form link is public —
 * the workflow id in the URL is the only secret — the same as a webhook
 * URL.
 */

import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { isAgentPaused } from '@/lib/agents/paused'
import { MAX_INPUT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { rateLimit, getClientIp } from '@/lib/rateLimit'
import {
  DRAFT_FORM_MESSAGE,
  getFormDefinition,
  isDraftAgent,
  runFormSubmission,
} from '@/lib/triggers/forms'
import type { Agent } from '@/lib/mongo/agent'
import { deploymentAnswerText } from '@/lib/workflow/sourceVisibility'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function resultPage(workflowId: string, ok: boolean, output: string, error?: string): Response {
  const title = ok ? 'Thanks — your form was submitted' : 'Something went wrong'
  const body = ok
    ? `<p>Your agent ran and returned:</p><pre>${escapeHtml(output)}</pre>`
    : `<p>${escapeHtml(error || 'The workflow could not run.')}</p>`
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:640px;margin:3rem auto;padding:0 1rem;line-height:1.5}pre{white-space:pre-wrap;background:rgba(0,0,0,0.04);padding:1rem;border-radius:8px}</style></head><body><h1>${escapeHtml(title)}</h1>${body}<p><a href="/form/${escapeHtml(workflowId)}">Submit another response</a></p></body></html>`
  return new NextResponse(html, { status: ok ? 200 : 500, headers: { 'content-type': 'text/html; charset=utf-8' } })
}

export async function formsGet(workflowId: string): Promise<Response> {
  if (!ObjectId.isValid(workflowId)) {
    return NextResponse.json({ error: 'workflowId must be a valid id' }, { status: 400 })
  }
  let db
  try {
    db = await getDb()
  } catch {
    return NextResponse.json({ error: 'Database is not available' }, { status: 503 })
  }
  const agent = await db.collection('agents').findOne({ _id: new ObjectId(workflowId) })
  if (!agent) return NextResponse.json({ error: 'Form not found' }, { status: 404 })
  // All-working (Lane C): a draft agent has no live form — its link
  // answers 404 in plain words instead of rendering the unpublished
  // draft's form. A paused agent still renders (only its submissions
  // are refused); an old row with no status field behaves as today.
  if (isDraftAgent(agent as unknown as { status?: unknown })) {
    return NextResponse.json({ error: DRAFT_FORM_MESSAGE }, { status: 404 })
  }
  const definition = getFormDefinition(agent as unknown as Agent)
  if (!definition) {
    return NextResponse.json(
      { error: 'This workflow has no Form Trigger, so it has no hosted form' },
      { status: 404 },
    )
  }
  return NextResponse.json(definition)
}

export async function formsPost(
  request: NextRequest,
  workflowId: string,
): Promise<Response> {
  if (!ObjectId.isValid(workflowId)) {
    return NextResponse.json({ error: 'workflowId must be a valid id' }, { status: 400 })
  }

  const contentType = request.headers.get('content-type') || ''
  const wantsHtml =
    contentType.includes('application/x-www-form-urlencoded') ||
    (request.headers.get('accept') || '').includes('text/html')

  // A public form submission runs a real workflow (LLM spend), so it is
  // throttled per workflow (30/min). No origin check here: forms are
  // meant to be submitted from outside pages too.
  const formRl = await rateLimit(`forms:${workflowId}:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!formRl.ok) {
    const msg = 'Too many requests'
    if (wantsHtml) return resultPage(workflowId, false, '', msg)
    return NextResponse.json({ error: msg, retryAfterMs: formRl.retryAfterMs }, { status: 429 })
  }

  let values: Record<string, unknown>
  if (contentType.includes('application/json')) {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Body must be a JSON object of field values' }, { status: 400 })
    }
    values = body as Record<string, unknown>
  } else if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
    const form = await request.formData().catch(() => null)
    if (!form) return NextResponse.json({ error: 'Could not read the submitted form' }, { status: 400 })
    values = {}
    for (const [key, value] of form.entries()) {
      if (typeof value !== 'string') {
        // A file's bytes cannot ride into the workflow; submitting
        // just its name would pretend the file was received.
        return NextResponse.json(
          { error: 'File uploads are not supported by this form yet. Remove the file and try again.' },
          { status: 400 },
        )
      }
      values[key] = value
    }
  } else {
    const text = await request.text().catch(() => '')
    if (!text.trim()) {
      return NextResponse.json({ error: 'Body must be JSON or a form submission' }, { status: 400 })
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      values = parsed as Record<string, unknown>
    } catch {
      values = { input: text }
    }
  }

  const asText = JSON.stringify(values)
  if (isTooLong(asText, MAX_INPUT_CHARS)) {
    const err = lengthError('input', MAX_INPUT_CHARS)
    if (wantsHtml) return resultPage(workflowId, false, '', err.error)
    return NextResponse.json({ error: err.error }, { status: err.status })
  }

  let db
  try {
    db = await getDb()
  } catch {
    if (wantsHtml) return resultPage(workflowId, false, '', 'Database is not available')
    return NextResponse.json({ error: 'Database is not available' }, { status: 503 })
  }

  // Paused agents do not run: a submission for one is refused in plain
  // words before runFormSubmission is reached, so no LLM call is made.
  // A missing agent falls through to runFormSubmission, which answers
  // 404 exactly as today.
  const agent = await db.collection('agents').findOne({ _id: new ObjectId(workflowId) })
  if (agent && isAgentPaused(agent as unknown as Agent)) {
    const message = 'This agent is paused.'
    if (wantsHtml) return resultPage(workflowId, false, '', message)
    return NextResponse.json({ error: message }, { status: 403 })
  }

  // All-working (Lane C): a draft agent's form is not live — a
  // submission for one is refused in plain words before anything runs,
  // so the unpublished draft can never be reached through its public
  // form link.
  if (agent && isDraftAgent(agent as unknown as { status?: unknown })) {
    if (wantsHtml) return resultPage(workflowId, false, '', DRAFT_FORM_MESSAGE)
    return NextResponse.json({ error: DRAFT_FORM_MESSAGE }, { status: 404 })
  }

  let result
  try {
    result = await runFormSubmission(db, workflowId, values)
  } catch (error) {
    // Only a deliberate 4xx refusal echoes its plain message (e.g.
    // form not found). Anything else — 5xx infra detail, or a thrown
    // status outside 400-499 such as 200 — is a generic 500, never a
    // 200-with-error (merge round; orchestrate pattern).
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const message = error instanceof Error ? error.message : 'Form submission failed'
      if (wantsHtml) return resultPage(workflowId, false, '', message)
      return NextResponse.json({ error: message }, { status })
    }
    logError('[forms] submission failed:', error)
    const generic = 'Form submission failed. Please try again.'
    if (wantsHtml) return resultPage(workflowId, false, '', generic)
    return NextResponse.json({ error: generic }, { status: 500 })
  }

  // Sources by mode: a form submitter is an end user — the answer
  // (HTML page or JSON) carries no Source: markers, document names
  // or source fields. The owner's run record keeps them.
  const cleanOutput = deploymentAnswerText(result.output, result.sources)
  if (wantsHtml) return resultPage(workflowId, result.ok, cleanOutput, result.error)
  if (!result.ok) {
    return NextResponse.json(
      { executed: false, agentId: result.agentId, output: cleanOutput, error: result.error || 'Workflow run failed' },
      { status: 500 },
    )
  }
  return NextResponse.json({
    executed: true,
    agentId: result.agentId,
    agentName: result.agentName,
    output: cleanOutput,
    model: result.model,
    provider: result.provider,
    deployed: result.deployed,
  })
}
