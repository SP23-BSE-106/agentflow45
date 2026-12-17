/**
 * Integrations API — list (AF-011).
 *
 *   GET /api/integrations — every shipped integration with the
 *   caller's connection status (connected, credential id/name only).
 *
 * Guests get the provider list with connected:false — a guest has no
 * stored credentials and must never see another user's. No key
 * material is ever returned by this route.
 */

import { NextRequest, NextResponse } from 'next/server'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

import { getOptionalAuth, loginRequiredResponse } from '@/lib/auth/session'
import { listIntegrations } from '@/lib/integrations/registry'
import { buildConnectionStatus } from '@/lib/integrations/connections'
import { listCredentials } from '@/lib/credentials/store'
import { errorResponse, logError } from '@/lib/api/errors'

export async function GET(request: NextRequest) {
  const rl = await rateLimit(`integrations:list:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  try {
    const auth = await getOptionalAuth()
    // Database/config fault during verification: plain 503, never 401/guest.
    if (auth instanceof NextResponse) return auth
    if (auth === 'invalid') return loginRequiredResponse()
    const userId = auth === 'guest' ? null : auth.userId
    const adapters = listIntegrations()
    const rows = userId ? await listCredentials(userId) : []
    const integrations = []
    for (const adapter of adapters) {
      integrations.push(await buildConnectionStatus(adapter, userId, rows))
    }
    return NextResponse.json({ integrations, guest: auth === 'guest' })
  } catch (error) {
    logError('integrations list failed', error)
    return errorResponse(error, 'Failed to list integrations. Try again.')
  }
}
