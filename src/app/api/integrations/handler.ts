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

import { NextResponse } from 'next/server'

import { getOptionalAuth, loginRequiredResponse } from '@/lib/auth/session'
import { listIntegrations } from '@/lib/integrations/registry'
import { buildConnectionStatus } from '@/lib/integrations/connections'

export async function GET() {
  try {
    const auth = await getOptionalAuth()
    if (auth === 'invalid') return loginRequiredResponse()
    const userId = auth === 'guest' ? null : auth.userId
    const adapters = listIntegrations()
    const integrations = []
    for (const adapter of adapters) {
      integrations.push(await buildConnectionStatus(adapter, userId))
    }
    return NextResponse.json({ integrations, guest: auth === 'guest' })
  } catch (error) {
    console.error('[integrations] list failed:', error)
    return NextResponse.json({ error: 'Failed to list integrations' }, { status: 500 })
  }
}
