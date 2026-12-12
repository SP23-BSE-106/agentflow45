/**
 * Billing API (AF-020).
 *
 *   GET /api/billing — the caller's plan, limits and usage this month.
 *   GET /api/billing?teamId=<id> — the same, for one team.
 *
 * Login-only: guests get 401 (GUEST_LOGIN_REQUIRED), never another
 * user's numbers. Team billing is visible to the team owner only: a
 * team that does not exist answers 404, a team the caller does not own
 * answers 403. No key material is ever returned by this route.
 *
 * Stripe is deliberately NOT re-implemented here: checkout lives at
 * /api/payments/checkout, the signed webhook at /api/payments/webhook,
 * and this route only READS the subscription state those writers
 * maintain (plan, status, endsAt, past-due notice).
 */
import { NextResponse } from 'next/server'

import { getDb } from '@/lib/mongo/mongo'
import { requireAuth } from '@/lib/auth/session'
import { getBillingSummary } from '@/lib/billing/summary'
import { resolveTeamOwner } from '@/lib/billing/teams'

export async function GET(req: Request) {
  try {
    const auth = await requireAuth()
    if (auth instanceof NextResponse) return auth
    const userId = auth.userId

    const teamId = new URL(req.url).searchParams.get('teamId')
    const db = await getDb()
    if (teamId) {
      const ownerId = await resolveTeamOwner(db, teamId)
      if (ownerId === null) {
        return NextResponse.json({ error: 'Team not found.' }, { status: 404 })
      }
      if (ownerId !== userId) {
        return NextResponse.json(
          { error: 'Only the team owner can see team billing.' },
          { status: 403 },
        )
      }
    }

    const summary = await getBillingSummary(db, { userId, teamId })
    if (!summary) {
      return NextResponse.json({ error: 'Account not found.' }, { status: 404 })
    }
    return NextResponse.json({ ...summary, guest: false })
  } catch (error) {
    console.error('[billing] summary failed:', error)
    return NextResponse.json({ error: 'Could not load billing.' }, { status: 500 })
  }
}
