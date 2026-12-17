/**
 * Billing API (AF-020).
 *
 *   GET /api/billing — the caller's plan, limits and usage this month.
 *
 * Login-only: guests get 401 (GUEST_LOGIN_REQUIRED), never another
 * user's numbers. No key material is ever returned by this route.
 *
 * Stripe is deliberately NOT re-implemented here: checkout lives at
 * /api/payments/checkout, the signed webhook at /api/payments/webhook,
 * and this route only READS the subscription state those writers
 * maintain (plan, status, endsAt, past-due notice).
 */
import { NextResponse } from 'next/server'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { logError } from '@/lib/api/errors'

import { getDb } from '@/lib/mongo/mongo'
import { requireAuth } from '@/lib/auth/session'
import { getBillingSummary } from '@/lib/billing/summary'

export async function GET(req: Request) {
  const rl = await rateLimit(`billing:read:${getClientIp(req as never)}`, { windowMs: 60_000, max: 60 })
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  try {
    const auth = await requireAuth()
    if (auth instanceof NextResponse) return auth
    const userId = auth.userId

    const db = await getDb()
    const summary = await getBillingSummary(db, { userId })
    if (!summary) {
      return NextResponse.json({ error: 'Account not found.' }, { status: 404 })
    }
    return NextResponse.json({ ...summary, guest: false })
  } catch (error) {
    logError('[billing] summary failed:', error)
    return NextResponse.json({ error: 'Could not load billing.' }, { status: 500 })
  }
}
