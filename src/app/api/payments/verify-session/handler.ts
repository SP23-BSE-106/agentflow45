import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { getStripe } from '@/lib/stripe'
import { checkSessionGrantsPro, proSubscriptionEndsAt, type ProcessedStripeEvent } from '@/lib/payments'

/**
 * POST /api/payments/verify-session — grant 30 days of Pro for a paid
 * one-time checkout session. This return-path verification does not need a
 * Stripe webhook, but the customer must return to the app after checkout.
 *
 * Grants nothing unless Stripe says the session is paid AND the amount and
 * currency match the fixed Pro price. The Checkout session's server-created
 * metadata identifies the account, so return verification still works if the
 * browser does not send its login cookie back. Re-verification never extends
 * the paid term again.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const { sessionId } = body

    if (!sessionId) {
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

    // One grant per session id. A replay of an already-used session returns
    // success without extending the subscription again.
    const grantKey = `verify-session:${sessionId}`
    try {
      await db.collection<ProcessedStripeEvent>('processed_stripe_events').insertOne({
        _id: grantKey,
        type: 'verify-session',
        userId,
        receivedAt: new Date(),
      })
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        // The session has already been checked for payment and ownership
        // above. Treat a browser refresh as idempotent without granting again.
        return NextResponse.json({
          success: true,
          message: 'This payment was already verified. Your Pro access is active.',
        })
      }
      throw err
    }

    const paidThrough = proSubscriptionEndsAt()

    await users.updateOne(
      { _id: new ObjectId(userId) },
      {
        $set: {
          subscriptionStatus: 'active',
          subscriptionPlan: 'pro',
          subscriptionEndsAt: paidThrough,
          ...(typeof session.customer === 'string' ? { stripeCustomerId: session.customer } : {}),
          updatedAt: new Date(),
        },
        $unset: { stripeSubscriptionId: '' },
      },
    )

    return NextResponse.json({
      success: true,
      message: 'Payment verified! Your account has been upgraded to Pro for 30 days.',
    })
  } catch (error: unknown) {
    console.error('Verify checkout session error:', error)
    // Never echo the raw error: Stripe/provider internals are server-side.
    return NextResponse.json({ error: 'Payment verification failed. Please try again.' }, { status: 500 })

  }
}
