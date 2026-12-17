import { NextRequest, NextResponse } from 'next/server'
import { getClientIp, rateLimit } from '@/lib/rateLimit'

import { buildConnectionRows } from '@/lib/connections'
import { loadStoredKeyRows } from '@/lib/storedProviderKey'
import { getOptionalAuth, loginRequiredResponse } from '@/lib/auth/session'

/**
 * GET /api/settings/connections
 *
 * The unified connections overview: one row per registry preset, derived
 * from the preset list + server env presence + the signed-in user's stored
 * keys + their persisted last-test results. Adding a preset to the
 * registry makes its row appear automatically — no manual list anywhere.
 *
 * Guests get env-only rows + empty stored state: a guest has no stored
 * keys, and must never see another user's keys. The guest browser key is
 * client-side only, so the Settings page adds that row itself.
 *
 * No key material is ever returned: a stored key shows only its last
 * four characters, an env key only that it is set.
 */
export async function GET(request: NextRequest) {
  const rl = await rateLimit(`settings:connections:${getClientIp(request)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  const auth = await getOptionalAuth()
  // Database/config fault during verification: plain 503, never 401/guest.
  if (auth instanceof NextResponse) return auth
  if (auth === 'invalid') return loginRequiredResponse()

  const stored = auth === 'guest' ? [] : await loadStoredKeyRows(auth.userId)
  const connections = buildConnectionRows(stored)
  return NextResponse.json({ connections, guest: auth === 'guest' })
}
