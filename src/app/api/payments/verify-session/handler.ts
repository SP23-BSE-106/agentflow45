import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { getStripe } from '@/lib/stripe'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import {
  checkSessionGrantsPro,
  checkoutGrantKey,
  isProActive,
  legacyVerifyGrantKey,
  proGrantEndsAt,
  subscriptionEndsAtOf,
  type ProcessedStripeEvent,
  type SubscriptionLike,
} from '@/lib/payments'

/**
 * POST /api/payments/verify-session — grant 30 days of Pro for a paid
 * one-time checkout session. This return-path verification does not need a
 * Stripe webhook, but the customer must return to the app after checkout.
 *
 * Grants nothing unless Stripe says the session is complete and paid AND
 * the amount and currency match the fixed Pro price exactly. The Checkout
 * session's server-created metadata identifies the account, so return
 * verification still works if the browser does not send its login cookie
 * back — and it can only ever upgrade that named account.
 *
 * One grant per session, shared with the webhook (checkoutGrantKey): if
 * the webhook already granted this session, verification is a truthful
 * no-op; a second, distinct purchase stacks 30 days on the remaining
 * term. A failed grant removes its dedupe marker so a retry can succeed.
 */
export async function POST(req: NextRequest) {
  try {
    // Per-IP rate limit (merge round): session verification had no bucket.
    const rl = await rateLimit(`payments:verify-session:ip:${getClientIp(req)}`, { windowMs: 60_000, max: 60 })
    if (!rl.ok) {
      return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
    }
    const body = await req.json().catch(() => null)
    // A JSON null / non-object body is a plain 400, not a destructure
    // crash dressed as a 500 (merge round).
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Session ID is required' }, { status: 400 })
    }
    const { sessionId } = body as { sessionId?: unknown }

    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 255) {
      return NextResponse.json({ error: 'Session ID is required' }, { status: 400 })
    }

    // Verify session status, one-time mode, amount, currency, and owner with Stripe.
    const session = await getStripe().checkout.sessions.retrieve(sessionId)

    const userId = session.metadata?.userId
    if (!userId || !ObjectId.isValid(userId)) {
      return NextResponse.json({ error: 'Checkout session is not linked to a valid account.' }, { status: 400 })
    }

    const grantError = checkSessionGrantsPro(session, userId)
    if (grantError) {
      const status = grantError === 'This checkout session belongs to a different account.' ? 403 : 400
      return NextResponse.json({ error: grantError }, { status })
    }

    const db = await getDb()
    const users = db.collection('users')
    const user = await users.findOne({ _id: new ObjectId(userId) })
    if (!user) {
      return NextResponse.json({ error: 'The account linked to this payment no longer exists.' }, { status: 404 })
    }

    // One grant per session id, whichever path (webhook / verify) ran
    // first. The legacy key is honoured so sessions granted before the
    // keys were unified are not granted again.
    const processed = db.collection<ProcessedStripeEvent>('processed_stripe_events')
    const grantKey = checkoutGrantKey(sessionId)
    const already = await processed.findOne({
      _id: { $in: [grantKey, legacyVerifyGrantKey(sessionId)] },
    } as never)
    if (already) {
      return NextResponse.json({ success: true, message: replayMessage(user as SubscriptionLike) })
    }
    try {
      await processed.insertOne({
        _id: grantKey,
        type: 'checkout-session-grant',
        userId,
        receivedAt: new Date(),
      })
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        const fresh = await users.findOne({ _id: new ObjectId(userId) })
        return NextResponse.json({
          success: true,
          message: replayMessage((fresh ?? user) as SubscriptionLike),
        })
      }
      throw err
    }

    const paidThrough = proGrantEndsAt(user as SubscriptionLike)
    try {
      const result = await users.updateOne(
        { _id: new ObjectId(userId) },
        {
          $set: {
            subscriptionStatus: 'active',
            subscriptionPlan: 'pro',
            subscriptionEndsAt: paidThrough,
            stripeCheckoutSessionId: sessionId,
            ...(typeof session.customer === 'string' ? { stripeCustomerId: session.customer } : {}),
            ...(typeof session.payment_intent === 'string'
              ? { stripePaymentIntentId: session.payment_intent }
              : {}),
            updatedAt: new Date(),
          },
          $unset: { stripeSubscriptionId: '' },
        },
      )
      if (result.matchedCount === 0) {
        // The account vanished between the read and the write: claim no
        // success, and free the grant key so a retry can still grant.
        await processed.deleteOne({ _id: grantKey }).catch(() => undefined)
        return NextResponse.json(
          { error: 'The account linked to this payment no longer exists.' },
          { status: 404 },
        )
      }
    } catch (err) {
      await processed.deleteOne({ _id: grantKey }).catch(() => undefined)
      throw err
    }

    return NextResponse.json({
      success: true,
      message: `Payment verified! Your Pro access runs until ${formatDate(paidThrough)}.`,
    })
  } catch (error: unknown) {
    logError('Verify checkout session error:', error)
    // Lane D: an unknown/malformed Stripe session id is the caller's
    // error (400), not a server failure.
    const stripeType = (error as { type?: unknown } | null)?.type
    const stripeCode = (error as { code?: unknown } | null)?.code
    if (stripeType === 'StripeInvalidRequestError' || stripeCode === 'resource_missing') {
      return NextResponse.json({ error: 'That checkout session could not be found.' }, { status: 400 })
    }
    // Never echo the raw error: Stripe/provider internals are server-side.
    return NextResponse.json({ error: 'Payment verification failed. Please try again.' }, { status: 500 })
  }
}

function formatDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
}

/**
 * The replay answer states the account's real state: Pro active until a
 * date, or plainly not active. It never claims active access that the
 * paid term does not back.
 */
function replayMessage(user: SubscriptionLike): string {
  if (isProActive(user)) {
    const endsAt = subscriptionEndsAtOf(user)
    return endsAt
      ? `This payment was already verified. Your Pro access runs until ${formatDate(endsAt)}.`
      : 'This payment was already verified. Your Pro access is active.'
  }
  return 'This payment was already verified, but Pro is not active on this account now. If you just paid, give it a moment and check your billing page.'
}
