/**
 * The one place that defines what Pro costs. The price is fixed here on the
 * server — no handler ever takes a price, amount, or line item from the
 * client. Checkout builds its line items from these constants, and both
 * verify-session and the webhook refuse to grant Pro unless the Stripe
 * session actually completed a one-time payment for this amount in this
 * currency.
 */

export const PRO_PRICE_CENTS = 1900 // $19.00
export const PRO_PRICE_CURRENCY = 'usd'
export const PRO_PLAN_DAYS = 30

/** One row per Stripe event id (or checkout-session grant) that already ran. */
export type ProcessedStripeEvent = {
  _id: string
  type: string
  userId?: string
  receivedAt: Date
}

export function proSubscriptionEndsAt(from: Date = new Date()): Date {
  return new Date(from.getTime() + PRO_PLAN_DAYS * 24 * 60 * 60 * 1000)
}

/**
 * The paid-through date after one more Pro purchase: 30 days stacked on
 * whatever paid time is left, never a reset to 30 days from now. Buying
 * again with 90 days left gives 120, not 30 — a purchase must never
 * shorten the term the user already paid for. A lapsed or paused term
 * restarts from now.
 */
export function proGrantEndsAt(user: SubscriptionLike, now: Date = new Date()): Date {
  const currentEndsAt = subscriptionEndsAtOf(user)
  const base =
    isProActive(user, now) && currentEndsAt && currentEndsAt.getTime() > now.getTime()
      ? currentEndsAt
      : now
  return proSubscriptionEndsAt(base)
}

/**
 * The dedupe key for one paid checkout session, shared by the webhook and
 * verify-session so the same session grants Pro exactly once whichever
 * path runs first (or however late the other path replays it).
 */
export function checkoutGrantKey(sessionId: string): string {
  return `checkout-session:${sessionId}`
}

/** The pre-unification verify-session grant key; still honoured as granted. */
export function legacyVerifyGrantKey(sessionId: string): string {
  return `verify-session:${sessionId}`
}

/**
 * Whether this deployment must only accept live-mode Stripe objects.
 * Production is live; every other environment is test. A live-mode
 * session/event in a test deployment (or the reverse) is a mode mix-up
 * and must grant nothing.
 */
export function expectedStripeLivemode(): boolean {
  return process.env.NODE_ENV === 'production'
}

/**
 * The stored subscription fields the Pro gate reads. `subscriptionEndsAt`
 * is written by every Pro grant (verify-session and the webhook) and — since
 * the C1 fix — is the thing that decides whether a Pro record is still
 * live. Nothing else in the codebase may treat `subscriptionStatus ===
 * 'active'` as Pro without going through these helpers.
 */
export type SubscriptionLike = {
  subscriptionPlan?: string | null
  subscriptionStatus?: string | null
  subscriptionEndsAt?: Date | string | null
  trialEndsAt?: Date | string | null
  createdAt?: Date | string | null
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/** The paid-term end of a subscription record, or null when it has none. */
export function subscriptionEndsAtOf(user: SubscriptionLike): Date | null {
  return toDate(user.subscriptionEndsAt)
}

/**
 * Trial end with the same createdAt + 90d fallback the profile endpoint
 * uses, so a user whose row predates `trialEndsAt` is judged by the same
 * date the UI shows.
 */
export function effectiveTrialEndsAt(user: SubscriptionLike): Date | null {
  const explicit = toDate(user.trialEndsAt)
  if (explicit) return explicit
  const created = toDate(user.createdAt)
  if (!created) return null
  return new Date(created.getTime() + 90 * 24 * 60 * 60 * 1000)
}

/**
 * True while the paid Pro term is live: plan `pro`, status `active` — or
 * `canceled` but still paid up through the period end — and
 * `subscriptionEndsAt` in the future. A missing or past endsAt is never
 * Pro: every grant writes an endsAt, so its absence means no live paid
 * term. This is the C1 fix — the date is now read, not just written.
 */
export function isProActive(user: SubscriptionLike, now: Date = new Date()): boolean {
  if (user.subscriptionPlan !== 'pro') return false
  if (user.subscriptionStatus !== 'active' && user.subscriptionStatus !== 'canceled') return false
  const endsAt = toDate(user.subscriptionEndsAt)
  if (!endsAt) return false
  return endsAt.getTime() > now.getTime()
}

/**
 * The status the profile endpoint (and therefore the UI) reports. A Pro
 * record whose paid term has ended reports `expired` even though the stored
 * status still says `active` — the stored row is only ever flipped by a
 * webhook event, and expiry is a function of the date, not of an event
 * arriving.
 */
export function effectiveSubscriptionStatus(user: SubscriptionLike, now: Date = new Date()): string {
  if (user.subscriptionPlan === 'pro') {
    const stored = user.subscriptionStatus ?? 'active'
    if (stored === 'active' || stored === 'canceled') {
      if (!isProActive(user, now)) return 'expired'
      return stored
    }
    return stored
  }
  // Not a Pro record: a stored `active` is not a paid plan, and a trial
  // whose window has passed is expired, whatever the stored row says.
  const stored = user.subscriptionStatus ?? 'trialing'
  if (
    stored === 'past_due' ||
    stored === 'unpaid' ||
    stored === 'incomplete' ||
    stored === 'incomplete_expired' ||
    stored === 'pending_approval'
  ) {
    return stored
  }
  const trialEnds = effectiveTrialEndsAt(user)
  if (trialEnds && trialEnds.getTime() <= now.getTime()) return 'expired'
  if (stored === 'expired') return 'expired'
  return 'trialing'
}

/**
 * True while the user may create agents: a live Pro term, or a live trial.
 * A user whose only record is an expired Pro term (plan `pro`, not active)
 * has no trial to fall back on. A user with no dates at all (legacy rows)
 * is not locked out on missing data.
 */
export function hasActiveAccess(user: SubscriptionLike, now: Date = new Date()): boolean {
  if (isProActive(user, now)) return true
  if (user.subscriptionPlan === 'pro') return false
  const trialEnds = effectiveTrialEndsAt(user)
  if (!trialEnds) return true
  return trialEnds.getTime() > now.getTime()
}

export type PaidSessionLike = {
  mode?: string | null
  amount_total?: number | null
  currency?: string | null
  payment_status?: string | null
  status?: string | null
  livemode?: boolean | null
  metadata?: Record<string, string | undefined | null> | null
}

/**
 * Check a Stripe one-time checkout session before granting Pro. Returns an
 * error message when the session must not grant anything, else null.
 * `callerUserId` is the logged-in user asking for the upgrade; when it is
 * given, the session must belong to that user.
 */
export function checkSessionGrantsPro(
  session: PaidSessionLike,
  callerUserId?: string,
): string | null {
  if (session.mode !== 'payment') return 'This checkout session is not a one-time payment.'
  if (session.status !== 'complete') return 'This checkout session is not complete.'
  if (session.payment_status !== 'paid') return 'Payment incomplete or pending.'
  // Exact amount: checkout has automatic tax off and promotion codes off,
  // so a paid session for anything but the fixed price is not this product.
  if (session.amount_total !== PRO_PRICE_CENTS) {
    return `Paid amount does not match the Pro price of $${(PRO_PRICE_CENTS / 100).toFixed(2)}.`
  }
  if (typeof session.livemode === 'boolean' && session.livemode !== expectedStripeLivemode()) {
    return 'This checkout session was paid in the wrong Stripe mode for this deployment.'
  }
  if ((session.currency || '').toLowerCase() !== PRO_PRICE_CURRENCY) {
    return 'Paid currency does not match the Pro price.'
  }
  if (callerUserId !== undefined && session.metadata?.userId !== callerUserId) {
    return 'This checkout session belongs to a different account.'
  }
  return null
}

/** The fixed server-side line items for one 30-day Pro access purchase. */
export function proLineItems(): Array<Record<string, unknown>> {
  return [
    {
      price_data: {
        currency: PRO_PRICE_CURRENCY,
        product_data: {
          name: 'AgentFlow Pro - 30-day access',
          description: '30 days of Pro access. One-time payment; renew manually.',
        },
        unit_amount: PRO_PRICE_CENTS,
      },
      quantity: 1,
    },
  ]
}
