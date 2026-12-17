import { NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import type Stripe from 'stripe'
import { getStripe } from '@/lib/stripe'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { authErrorResponse } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { proLineItems } from '@/lib/payments'

export async function POST(req: Request) {
  try {
    // Per-IP rate limit (merge round): checkout creation had no bucket.
    const rl = await rateLimit(`payments:checkout:ip:${getClientIp(req)}`, { windowMs: 60_000, max: 30 })
    if (!rl.ok) {
      return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
    }
    const token = await getSessionTokenFromCookies()
    if (!token) {
      return NextResponse.json(
        { error: 'Log in before starting checkout so your payment can be applied to your account.' },
        { status: 401 },
      )
    }

    let userEmail: string | undefined
    let userId: string

    try {
      const payload = await verifyJwtSession(token)
      userEmail = payload.email
      userId = payload.sub
    } catch (error) {
      // DB/config fault is a plain 503, not "log in again" (merge round).
      // A stale or revoked session must not create a checkout that cannot be
      // tied to an account when Stripe redirects back.
      return authErrorResponse(error) ?? NextResponse.json(
        { error: 'Session expired or revoked — log in again.' },
        { status: 401 },
      )
    }

    // DOMAIN is required: a localhost fallback would send a paying user to
    // http://localhost:3000 after checkout, where the app does not exist.
    const domain = process.env.DOMAIN
    let domainUrl: URL
    if (process.env.NODE_ENV === 'development') {
      domainUrl = new URL(req.url)
    } else {
      if (!domain) {
        return NextResponse.json(
          { error: 'Checkout is not set up on this server yet. Please try again later.' },
          { status: 500 },
        )
      }
      domainUrl = new URL(domain)
    }
    if (domainUrl.protocol !== 'https:' && domainUrl.protocol !== 'http:') {
      return NextResponse.json(
        { error: 'Checkout is not set up on this server yet. Please try again later.' },
        { status: 500 },
      )
    }
    // In production the return URL carries the checkout session id, so it
    // must be HTTPS; plain HTTP would expose it in transit. (Development
    // keeps http://localhost working.)
    if (process.env.NODE_ENV === 'production' && domainUrl.protocol !== 'https:') {
      return NextResponse.json(
        { error: 'Checkout is not set up on this server yet. Please try again later.' },
        { status: 500 },
      )
    }
    const paymentUrl = `${domainUrl.origin}/dashboard/payment`

    // The price is fixed on the server. Client-supplied line items are
    // ignored entirely — a caller cannot check out for less than $19.
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      ui_mode: 'hosted_page',
      billing_address_collection: 'auto',
      phone_number_collection: {
        enabled: false,
      },
      automatic_tax: {
        enabled: false,
      },
      allow_promotion_codes: false,
      submit_type: 'auto',
      integration_identifier: 'hosted_web_0001',
      origin_context: 'web',
      mode: 'payment',
      customer_email: userEmail || undefined,
      metadata: {
        userId,
        userEmail: userEmail || '',
      },
      success_url: `${paymentUrl}?session_id={CHECKOUT_SESSION_ID}&success=true`,
      cancel_url: `${paymentUrl}?canceled=true`,
      line_items: proLineItems(),
    }

    const session = await getStripe().checkout.sessions.create(sessionParams)

    if (!session.url) {
      // No hosted page to send the payer to: that is a failure, not a
      // successful checkout with a null URL.
      console.error('Stripe checkout session created without a URL.')
      return NextResponse.json(
        { error: 'Could not start checkout. Please try again.' },
        { status: 502 },
      )
    }
    return NextResponse.json({ url: session.url, sessionId: session.id })
  } catch (error: unknown) {
    logError('Error creating Stripe checkout session:', error)
    // Never echo the raw error: Stripe internals are server-side.
    return NextResponse.json(
      { error: 'Could not start checkout. Please try again.' },
      { status: 500 }
    )
  }
}
