import { NextRequest, NextResponse } from 'next/server'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse } from '@/lib/auth/session'

export async function GET(request: NextRequest) {
  const rl = await rateLimit(`auth:me:${getClientIp(request)}`, { windowMs: 60_000, max: 120 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  const token = await getSessionTokenFromCookies()
  if (!token) return NextResponse.json({ user: null }, { status: 200 })

  try {
    const payload = await verifyJwtSession(token)
    return NextResponse.json({
      user: {
        id: payload.sub,
        email: payload.email,
        fullName: payload.fullName,
      },
    })
  } catch (error) {
    // DB/config fault is a plain 503, not "log in again" (merge round).
    // A session cookie is present but does not verify (expired, tampered, or
    // revoked by a password change): 401, never a silent downgrade to
    // { user: null }. No cookie at all still answers { user: null } above.
    return authErrorResponse(error) ?? NextResponse.json(
      { error: 'Session expired or revoked — log in again.' },
      { status: 401 },
    )
  }
}

