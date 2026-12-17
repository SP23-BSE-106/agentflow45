import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { MAX_INPUT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { loadRunnableAgent, runWorkflow } from '@/lib/workflow/runWorkflow'
import { deploymentAnswerText } from '@/lib/workflow/sourceVisibility'


/**
 * POST /api/agents/[id]/test-execute — "Send a test" for the Deployment page.
 *
 * Why this route exists instead of reusing POST /api/execute: /api/execute
 * is the public entry point, so it accepts app-password auth and — when the
 * agent has never been deployed — silently runs the saved draft instead of
 * the deployed agent. A test button must prove the DEPLOYED agent works, so
 * this route is session-only and deployed-only:
 *
 *   - signed-in session cookie only (no app password, no guest);
 *   - the agent must belong to the signed-in user;
 *   - the agent must be active with a deployed snapshot, otherwise 409 with
 *     a plain-words "deploy it first" message — the draft is never run here.
 *
 * The run itself is delegated to runWorkflow, the same single run entry
 * point /api/execute uses, so the deployed snapshot served here is exactly
 * the one outside callers get. No secret is accepted, echoed, or logged.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ip = getClientIp(request)
    const rl = await rateLimit(`agents:test-execute:${ip}`, { windowMs: 60_000, max: 20 })
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Too many requests. Wait a minute and try again.', retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      )
    }

    const token = await getSessionTokenFromCookies()
    if (!token) {
      return NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }
    let userId: string
    try {
      userId = String((await verifyJwtSession(token)).sub)
    } catch (error) {
      // DB/config fault is a plain 503, not \"log in again\" (merge round).
      return authErrorResponse(error) ?? NextResponse.json({ error: GUEST_LOGIN_REQUIRED }, { status: 401 })
    }

    const { id } = await params
    if (!ObjectId.isValid(id)) {
      return NextResponse.json({ error: 'That agent could not be found.' }, { status: 400 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'A message to send is required.' }, { status: 400 })
    }
    const input = typeof body.input === 'string' ? body.input.trim() : ''
    if (!input) {
      return NextResponse.json({ error: 'Type a message to send to the agent first.' }, { status: 400 })
    }
    if (isTooLong(input, MAX_INPUT_CHARS)) {
      const err = lengthError('input', MAX_INPUT_CHARS)
      return NextResponse.json({ error: err.error }, { status: err.status })
    }

    const db = await getDb()

    // Deployed-only gate: loadRunnableAgent reports which graph would run.
    // Anything other than the deployed snapshot is refused here — the draft
    // must never stand in for the live agent in a deployment test.
    const loaded = await loadRunnableAgent(db, userId, id)
    if ('error' in loaded) {
      const status = loaded.status === 404 ? 404 : loaded.status
      return NextResponse.json(
        { error: status === 404 ? 'That agent could not be found.' : loaded.error },
        { status },
      )
    }
    if (!loaded.deployed) {
      return NextResponse.json(
        {
          error:
            'This agent is not live yet, so there is nothing deployed to test. Open it in the Agent Builder and press Deploy first, then send the test again.',
          deployed: false,
        },
        { status: 409 },
      )
    }

    let result
    try {
      result = await runWorkflow({ db, userId, agentId: id, input })
    } catch (error) {
      // Only a deliberate 4xx refusal echoes its plain message; a
      // thrown status outside 400-499 (e.g. 200) is a generic 500,
      // never a 200-with-error (merge round).
      const status = (error as { status?: unknown }).status
      if (typeof status === 'number' && status >= 400 && status < 500) {
        const message = error instanceof Error ? error.message : 'The test could not run.'
        return NextResponse.json({ error: message }, { status })
      }
      console.error('[test-execute] run failed')
      return NextResponse.json({ error: 'The test could not run. Please try again.' }, { status: 500 })
    }

    if (!result.ok) {
      return NextResponse.json(
        {
          executed: false,
          agentId: result.agentId,
          agentName: result.agentName,
          output: deploymentAnswerText(result.output, result.sources),
          deployed: true,
          error: result.error ?? 'The agent could not answer.',
          executedAt: new Date().toISOString(),
        },
        { status: 502 },
      )
    }

    return NextResponse.json({
      executed: true,
      agentId: result.agentId,
      agentName: result.agentName,
      // Sources by mode: this proves the DEPLOYED agent, so the reply
      // is shaped exactly as an end user gets it — no sources field,
      // no Source: markers or document names in the answer. The owner
      // sees sources in the Testing Sandbox and run history instead.
      output: deploymentAnswerText(result.output, result.sources),
      model: result.model,
      provider: result.provider,
      deployed: true,
      executedAt: new Date().toISOString(),
    })
  } catch {
    console.error('[test-execute] failed')
    return NextResponse.json({ error: 'The test could not run. Please try again.' }, { status: 500 })
  }
}
