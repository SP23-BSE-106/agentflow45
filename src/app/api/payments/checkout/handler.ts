import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { getStripe } from '@/lib/stripe'
import { getSessionTokenFromCookies, verifyJwtSession } from '@/lib/auth/jwt'
import { proLineItems } from '@/lib/payments'

export async function POST(req: Request) {
  try {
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
    } catch {
      // A stale or revoked session must not create a checkout that cannot be
      // tied to an account when Stripe redirects back.
      return NextResponse.json(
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
          { error: 'DOMAIN is not set on the server, so the checkout return URL cannot be built. Set it to the deployed app URL.' },
          { status: 500 },
        )
      }
      domainUrl = new URL(domain)
    }
    if (domainUrl.protocol !== 'https:' && domainUrl.protocol !== 'http:') {
      return NextResponse.json(
        { error: 'The checkout return URL must use HTTP or HTTPS.' },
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

    return NextResponse.json({ url: session.url, sessionId: session.id })
  } catch (error: unknown) {
    console.error('Error creating Stripe checkout session:', error)
    // Never echo the raw error: Stripe internals are server-side.
    return NextResponse.json(
      { error: 'Could not start checkout. Please try again.' },
      { status: 500 }
    )
  }
}
