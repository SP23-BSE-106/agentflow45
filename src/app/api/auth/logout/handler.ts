import { NextRequest, NextResponse } from 'next/server'
import { authErrorResponse } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { logError } from '@/lib/api/errors'
import { ObjectId } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import {
  clearSessionToken,
  getSessionTokenFromCookies,
  isNoAuthMode,
  verifyJwtSession,
} from '@/lib/auth/jwt'

/**
 * Log out for real: clear the cookie AND revoke the session server-side
 * by bumping tokenVersion, so a copied token stops working instead of
 * staying valid for the rest of its 7 days. Sessions are stateless
 * JWTs with no per-device row, so this signs the account out
 * everywhere — the honest trade for a logout that actually revokes.
 * An absent/expired/tampered cookie still answers success (idempotent).
 */
export async function POST(request: NextRequest) {
  const rl = await rateLimit(`auth:logout:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  const token = await getSessionTokenFromCookies()
  if (token && !isNoAuthMode()) {
    try {
      const payload = await verifyJwtSession(token)
      if (ObjectId.isValid(payload.sub)) {
        const db = await getDb()
        await db
          .collection('users')
          .updateOne({ _id: new ObjectId(payload.sub) }, { $inc: { tokenVersion: 1 } })
      }
    } catch (error) {
      // Lane D: an invalid/expired token is idempotent success, but a
      // server fault means revocation may NOT have happened — clear the
      // cookie and say so with a 503 instead of fake success.
      const serverFault = authErrorResponse(error)
      await clearSessionToken()
      if (serverFault) return serverFault
      logError('[auth/logout] token already invalid:', error)
      return NextResponse.json({ success: true })
    }
  }
  await clearSessionToken()
  return NextResponse.json({ success: true })
}
