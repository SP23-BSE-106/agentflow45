import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse, GUEST_LOGIN_REQUIRED } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { webhookUrl } from '@/lib/triggers/webhooks'
import { publicOrigin } from '@/lib/publicOrigin'

/**
 * GET /api/agents/[id]/webhook-url — owner-only reveal of the agent's full
 * production webhook address, so the agent page can offer a working Copy
 * button for it (T2).
 *
 * Why this route exists: the production address carries the agent's
 * `webhookSecret` as `?token=<redacted> and that secret is returned exactly
 * once at creation and projected out of every list/get response (C-6), so
 * the page cannot show a working address from the agent data it already
 * has. Copying the token-less address would hand out a dead link.
 *
 * Security, mirroring the existing test-register endpoint (which already
 * returns a secret-bearing test URL to the owner on demand):
 *
 *   - signed-in session cookie only (no app password, no guest);
 *   - the agent must belong to the signed-in user (404 otherwise — the
 *     same answer as for an unknown agent, so ownership is not leaked);
 *   - rate-limited (10/minute per client) because the answer is a secret;
 *   - the token is never logged anywhere in this route.
 *
 * Agents made before `webhookSecret` existed use the old secret-URL model
 * (no token needed — see webhookRoute.ts), so for them the bare production
 * address is the working one and is returned as-is.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ip = getClientIp(request)
    const rl = await rateLimit(`agents:webhook-url:${ip}`, { windowMs: 60_000, max: 10 })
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

    const db = await getDb()
    const agent = await db
      .collection('agents')
      .findOne({ _id: new ObjectId(id), userId }, { projection: { webhookSecret: 1 } })
    if (!agent) {
      return NextResponse.json({ error: 'That agent could not be found.' }, { status: 404 })
    }

    const origin = publicOrigin(request)
    const secret = typeof agent.webhookSecret === 'string' ? agent.webhookSecret : undefined
    return NextResponse.json({ url: webhookUrl(id, 'production', origin, secret) })
  } catch {
    console.error('[webhook-url] failed')
    return NextResponse.json({ error: 'The address could not be shown. Please try again.' }, { status: 500 })
  }
}
