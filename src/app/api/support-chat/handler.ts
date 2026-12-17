import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'

import { isCrossOriginRequest } from '@/lib/originCheck'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { MAX_INPUT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { validateExecuteHistory } from '@/lib/workflow/runWorkflow'
import * as execute from '../execute/handler'
import { deploymentAnswerText } from '@/lib/workflow/sourceVisibility'

const SUPPORT_CHAT_RATE_LIMIT = { windowMs: 60_000, max: 20 }

function publicError(status: number): string {
  if (status === 401 || status === 403) return 'Support chat is not available right now.'
  if (status === 404) return 'The support agent is not available right now.'
  if (status === 429) return 'Too many messages. Please wait a moment and try again.'
  return 'Sorry, support chat is temporarily unavailable. Please try again.'
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin')
  if (!origin || isCrossOriginRequest(request)) {
    return NextResponse.json({ error: 'This request must come from the AgentFlow website.' }, { status: 403 })
  }

  const agentId = process.env.AGENTFLOW_SUPPORT_AGENT_ID?.trim()
  const apiKey = process.env.AGENTFLOW_SUPPORT_API_KEY?.trim()
  if (!agentId || !/^[a-f\d]{24}$/i.test(agentId) || !apiKey) {
    return NextResponse.json({ error: 'Support chat is not configured yet.' }, { status: 503 })
  }

  const ip = getClientIp(request)
  const limit = await rateLimit(`support-chat:${ip}`, SUPPORT_CHAT_RATE_LIMIT)
  if (!limit.ok) {
    return NextResponse.json(
      { error: 'Too many messages. Please wait a moment and try again.', retryAfterMs: limit.retryAfterMs },
      { status: 429 },
    )
  }

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 })
  }

  const opening = body.opening === true
  if (body.opening !== undefined && typeof body.opening !== 'boolean') {
    return NextResponse.json({ error: 'opening must be a boolean.' }, { status: 400 })
  }

  const input = typeof body.input === 'string' ? body.input : ''
  if (!opening && !input.trim()) {
    return NextResponse.json({ error: 'input is required.' }, { status: 400 })
  }
  if (isTooLong(input, MAX_INPUT_CHARS)) {
    const error = lengthError('input', MAX_INPUT_CHARS)
    return NextResponse.json({ error: error.error }, { status: error.status })
  }

  const checkedHistory = validateExecuteHistory(body.history)
  if (!checkedHistory.ok) {
    return NextResponse.json({ error: checkedHistory.error }, { status: 400 })
  }

  const headers = new Headers({
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  })
  const forwardedFor = request.headers.get('x-forwarded-for')
  if (forwardedFor) headers.set('x-forwarded-for', forwardedFor)

  const executeRequest = new NextRequest(new URL('/api/execute', request.url), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      agentId,
      input: opening ? '' : input.trim(),
      ...(opening ? { opening: true } : {}),
      history: checkedHistory.history,
    }),
  })

  try {
    const response = await execute.POST(executeRequest)
    const result = await response.json().catch(() => null)
    if (!response.ok || !result || result.executed === false || typeof result.output !== 'string') {
      return NextResponse.json(
        { error: publicError(response.status === 200 ? 502 : response.status) },
        { status: response.status === 200 ? 502 : response.status },
      )
    }

    const suggestions = Array.isArray(result.suggestions)
      ? result.suggestions
          .filter((item: unknown): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, 6)
      : []

    // Sources by mode: the public widget is deployment — clean answer
    // only (the execute call above already shapes it; this is the
    // belt to that braces, at the widget's own boundary).
    return NextResponse.json({ output: deploymentAnswerText(result.output), suggestions })
  } catch (error) {
    logError('support-chat', error)
    return NextResponse.json({ error: publicError(502) }, { status: 502 })
  }
}
