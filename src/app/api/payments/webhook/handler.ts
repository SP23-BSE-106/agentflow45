import { NextRequest, NextResponse } from 'next/server'
import { logError } from '@/lib/api/errors'
import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { getStripe } from '@/lib/stripe'
import {
  PRO_PLAN_DAYS,
  PRO_PRICE_CENTS,
  PRO_PRICE_CURRENCY,
  checkSessionGrantsPro,
  checkoutGrantKey,
  expectedStripeLivemode,
  legacyVerifyGrantKey,
  proGrantEndsAt,
  proSubscriptionEndsAt,
  subscriptionEndsAtOf,
  type ProcessedStripeEvent,
  type SubscriptionLike,
} from '@/lib/payments'

/** A user row as the lifecycle handlers read it. */
type StripeUser = { _id: ObjectId } & SubscriptionLike & Record<string, unknown>

type StripeEvent = {
  id: string
  type: string
  created?: number | null
  livemode?: boolean | null
  data: { object: Record<string, unknown> }
}

/**
 * POST /api/payments/webhook — Stripe webhook, fail-closed.
 *
 * The webhook secret must be set (and look like a webhook secret) AND the
 * request must carry a valid `stripe-signature` header. Anything else is
 * refused with 400 and grants nothing — there is no unsigned fallback.
 * Live/test mode must match the deployment. Each Stripe event id is
 * claimed in `processed_stripe_events` before anything is granted, so
 * replaying an event cannot extend a subscription twice — but a claim
 * whose handling fails is released again, so Stripe's retry of a paid
 * event can still grant instead of being swallowed as a duplicate.
 *
 * Binding: a checkout grant goes only to the account named in the
 * session's server-created metadata; lifecycle events match only by the
 * stored Stripe subscription/customer/payment-intent ids. There is no
 * email fallback — a payer email must never upgrade a different account.
 *
 * Ordering: lifecycle events carry `created`; an event older than the
 * last one applied to that user (`stripeLastEventAt`) is acknowledged
 * and ignored, so a delayed `subscription.updated(active)` cannot
 * resurrect a canceled Pro and a stale payment failure cannot pause a
 * paid one. Checkout grants are exempt from the stale check (a delayed
 * paid session is still a payment) and are deduped by session id,
 * shared with verify-session, so one session grants exactly once and a
 * distinct purchase stacks 30 days on the remaining term.
 *
 * Lifecycle events handled:
 * - `checkout.session.completed` /
 *   `checkout.session.async_payment_succeeded` — grant Pro for 30 days.
 * - `invoice.payment_succeeded` — renewal: extend the paid term to the
 *   invoice's period end (never shorten it).
 * - `customer.subscription.deleted` — Pro ends at the subscription's
 *   period end; status becomes `canceled` (a paid-up cancellation keeps
 *   Pro until that date, then the expiry gate removes it).
 * - `customer.subscription.updated` — status sync: `active` restores /
 *   extends Pro to the current period end, `cancel_at_period_end` and
 *   `canceled` end it at the period end, `past_due` / `unpaid` /
 *   `incomplete*` record the failure state on a Pro record.
 * - `invoice.payment_failed` — status becomes `past_due` on a Pro
 *   record (the paid term itself is left untouched; the Pro gate denies
 *   while `past_due`).
 * - `charge.refunded` — a full refund removes the 30 days that purchase
 *   bought; a partial refund changes nothing.
 * - `charge.dispute.created` — the bank is clawing the payment back, so
 *   Pro bought by that charge is suspended (`disputed`) until the
 *   dispute closes; the paid-through date is kept for restoration.
 * - `charge.dispute.closed` — won: the suspended term is restored as it
 *   was. Lost: the money is gone, so the 30 days that purchase bought
 *   are removed, exactly like a full refund.
 * - `checkout.session.async_payment_failed` — nothing was paid, no
 *   state change.
 * Any other event type is acknowledged with `{ received: true }` and no
 * state change.
 */
export async function POST(req: NextRequest) {
  const bodyText = await req.text()
  const sig = req.headers.get('stripe-signature')
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET

  if (!webhookSecret) {
    console.error('Stripe webhook secret is not configured; refusing webhook.')
    return NextResponse.json({ error: 'Webhook is not set up on this server yet.' }, { status: 400 })
  }
  if (!webhookSecret.startsWith('whsec_')) {
    // A secret key (or anything else) pasted into the webhook-secret slot
    // would make every signature check fail obscurely; refuse plainly.
    console.error('Stripe webhook secret is malformed; refusing webhook.')
    return NextResponse.json({ error: 'Webhook is not set up on this server yet.' }, { status: 400 })
  }
  if (!sig) {
    return NextResponse.json({ error: 'Missing Stripe signature.' }, { status: 400 })
  }

  let event: StripeEvent
  try {
    event = getStripe().webhooks.constructEvent(bodyText, sig, webhookSecret) as unknown as StripeEvent
  } catch (err: unknown) {
    logError('Webhook signature verification failed:', err)
    return NextResponse.json({ error: 'Invalid signature.' }, { status: 400 })
  }

  if (
    !event ||
    typeof event.id !== 'string' ||
    !event.id ||
    typeof event.type !== 'string' ||
    !event.type ||
    !event.data ||
    typeof event.data.object !== 'object' ||
    event.data.object === null
  ) {
    return NextResponse.json({ error: 'Malformed Stripe event.' }, { status: 400 })
  }
  if (typeof event.livemode === 'boolean' && event.livemode !== expectedStripeLivemode()) {
    console.error('Stripe webhook arrived in the wrong mode for this deployment; refusing.')
    return NextResponse.json({ error: 'Webhook mode does not match this deployment.' }, { status: 400 })
  }

  const db = await getDb()
  const processed = db.collection<ProcessedStripeEvent>('processed_stripe_events')

  // Claim the event id before granting anything. The event id is the
  // document _id, so a replay hits a duplicate-key error.
  try {
    await processed.insertOne({
      _id: event.id,
      type: event.type,
      receivedAt: new Date(),
    })
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code
    if (code === 11000) {
      return NextResponse.json({ received: true, duplicate: true })
    }
    throw err
  }

  try {
    const response = await handleEvent(db, event)
    if (response.status >= 400) {
      // The grant did not happen: release the claim so Stripe's retry of
      // this same event is processed, not swallowed as a duplicate.
      await processed.deleteOne({ _id: event.id }).catch(() => undefined)
    }
    return response
  } catch (err) {
    await processed.deleteOne({ _id: event.id }).catch(() => undefined)
    logError('Stripe webhook handling failed:', err)
    return NextResponse.json({ error: 'Webhook handling failed.' }, { status: 500 })
  }
}

async function handleEvent(
  db: Awaited<ReturnType<typeof getDb>>,
  event: StripeEvent,
): Promise<NextResponse> {
  const users = db.collection('users')

  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object as {
      id?: string | null
      amount_total?: number | null
      currency?: string | null
      payment_status?: string | null
      status?: string | null
      livemode?: boolean | null
      metadata?: Record<string, string | undefined | null> | null
      customer?: string | null
      subscription?: string | null
      payment_intent?: string | null
    }
    // The session must have paid the exact Pro price. The caller here is
    // Stripe itself (signature verified), so no caller-user check
    // applies; the session's own metadata must name the account.
    const grantError = checkSessionGrantsPro(session)
    if (grantError) {
      logError('Webhook session did not pay the Pro price; granting nothing.', grantError)
      return NextResponse.json({ error: grantError }, { status: 400 })
    }

    const userId = session.metadata?.userId
    if (!userId || !ObjectId.isValid(userId)) {
      // No email fallback: a session that does not name an account is
      // not one of ours and grants nothing to anybody.
      return NextResponse.json({ error: 'Session is not linked to a valid account.' }, { status: 400 })
    }
    const user = (await users.findOne({ _id: new ObjectId(userId) })) as StripeUser | null
    if (!user) {
      return NextResponse.json({ error: 'Session matched no user.' }, { status: 400 })
    }

    // One grant per checkout session, shared with verify-session.
    const processed = db.collection<ProcessedStripeEvent>('processed_stripe_events')
    const sessionId = typeof session.id === 'string' && session.id ? session.id : null
    let grantKey: string | null = null
    if (sessionId) {
      grantKey = checkoutGrantKey(sessionId)
      const already = await processed.findOne({
        _id: { $in: [grantKey, legacyVerifyGrantKey(sessionId)] },
      } as never)
      if (already) {
        return NextResponse.json({ received: true, duplicate: true })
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
          return NextResponse.json({ received: true, duplicate: true })
        }
        throw err
      }
    }

    const paidThrough = proGrantEndsAt(user)
    try {
      const result = await users.updateOne(
        { _id: new ObjectId(userId) },
        {
          $set: {
            subscriptionStatus: 'active',
            subscriptionPlan: 'pro',
            subscriptionEndsAt: paidThrough,
            ...(sessionId ? { stripeCheckoutSessionId: sessionId } : {}),
            ...(typeof session.customer === 'string' && session.customer
              ? { stripeCustomerId: session.customer }
              : {}),
            ...(typeof session.payment_intent === 'string' && session.payment_intent
              ? { stripePaymentIntentId: session.payment_intent }
              : {}),
            ...(typeof session.subscription === 'string' && session.subscription
              ? { stripeSubscriptionId: session.subscription }
              : {}),
            ...watermarkFields(user, event),
            updatedAt: new Date(),
          },
          ...(typeof session.subscription === 'string' && session.subscription
            ? {}
            : { $unset: { stripeSubscriptionId: '' } }),
        },
      )
      if (result.matchedCount === 0) {
        if (grantKey) await processed.deleteOne({ _id: grantKey }).catch(() => undefined)
        return NextResponse.json({ error: 'Session matched no user.' }, { status: 400 })
      }
    } catch (err) {
      if (grantKey) await processed.deleteOne({ _id: grantKey }).catch(() => undefined)
      throw err
    }
    return NextResponse.json({ received: true })
  }

  if (event.type === 'invoice.payment_succeeded') {
    const invoice = event.data.object as {
      amount_paid?: number | null
      currency?: string | null
      customer?: string | Record<string, unknown> | null
      subscription?: string | Record<string, unknown> | null
      period_end?: number | null
      lines?: { data?: Array<{ period?: { end?: number | null } | null }> | null } | null
    }
    if (typeof invoice.amount_paid !== 'number' || invoice.amount_paid < PRO_PRICE_CENTS) {
      return NextResponse.json({ error: 'Invoice did not record a Pro payment.' }, { status: 400 })
    }
    if ((invoice.currency || '').toLowerCase() !== PRO_PRICE_CURRENCY) {
      return NextResponse.json({ error: 'Invoice currency does not match the Pro price.' }, { status: 400 })
    }
    const user = await findUserForStripeIds(db, {
      subscriptionId: stripeId(invoice.subscription),
      customerId: stripeId(invoice.customer),
    })
    if (!user) {
      return NextResponse.json({ error: 'Invoice matched no user.' }, { status: 400 })
    }
    if (isStaleEvent(user, event)) {
      return NextResponse.json({ received: true, stale: true })
    }
    // The paid-through date is the invoice period end; fall back to a fresh
    // 30 days when Stripe did not send one. A renewal never shortens the
    // term a user already has (e.g. a late duplicate invoice).
    const periodEnd =
      unixSecondsToDate(invoice.period_end) ??
      unixSecondsToDate(invoice.lines?.data?.[0]?.period?.end ?? null)
    const freshEndsAt = periodEnd && periodEnd.getTime() > Date.now() ? periodEnd : proSubscriptionEndsAt()
    const currentEndsAt = subscriptionEndsAtOf(user)
    const endsAt =
      currentEndsAt && currentEndsAt.getTime() > freshEndsAt.getTime() ? currentEndsAt : freshEndsAt
    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          subscriptionStatus: 'active',
          subscriptionPlan: 'pro',
          subscriptionEndsAt: endsAt,
          ...(stripeId(invoice.customer) ? { stripeCustomerId: stripeId(invoice.customer) } : {}),
          ...(stripeId(invoice.subscription)
            ? { stripeSubscriptionId: stripeId(invoice.subscription) }
            : {}),
          ...watermarkFields(user, event),
          updatedAt: new Date(),
        },
      },
    )
    return NextResponse.json({ received: true })
  }

  if (event.type === 'invoice.payment_failed') {
    const invoice = event.data.object as {
      customer?: string | Record<string, unknown> | null
      subscription?: string | Record<string, unknown> | null
    }
    const user = await findUserForStripeIds(db, {
      subscriptionId: stripeId(invoice.subscription),
      customerId: stripeId(invoice.customer),
    })
    if (!user) {
      return NextResponse.json({ error: 'Invoice matched no user.' }, { status: 400 })
    }
    if (isStaleEvent(user, event)) {
      return NextResponse.json({ received: true, stale: true })
    }
    // A failed invoice on a record that is not Pro (trial/free) changes
    // nothing: it must not pause a trial it does not belong to.
    if (user.subscriptionPlan !== 'pro') {
      await users.updateOne(
        { _id: user._id },
        { $set: { ...watermarkFields(user, event), updatedAt: new Date() } },
      )
      return NextResponse.json({ received: true })
    }
    // Recorded exactly as: status `past_due`, paid term untouched. The Pro
    // gate denies while `past_due` (it requires status `active` or a paid-up
    // `canceled`), so a failed renewal stops Pro even if the old endsAt has
    // not passed yet; paying again (invoice.payment_succeeded) restores it.
    await users.updateOne(
      { _id: user._id },
      { $set: { subscriptionStatus: 'past_due', ...watermarkFields(user, event), updatedAt: new Date() } },
    )
    return NextResponse.json({ received: true })
  }

  if (event.type === 'customer.subscription.deleted' || event.type === 'customer.subscription.updated') {
    const sub = event.data.object as {
      id?: string | null
      customer?: string | Record<string, unknown> | null
      status?: string | null
      cancel_at_period_end?: boolean | null
      current_period_end?: number | null
      items?: { data?: Array<{ current_period_end?: number | null }> | null } | null
    }
    const user = await findUserForStripeIds(db, {
      subscriptionId: sub.id ?? null,
      customerId: stripeId(sub.customer),
    })
    if (!user) {
      return NextResponse.json({ error: 'Subscription matched no user.' }, { status: 400 })
    }
    if (isStaleEvent(user, event)) {
      return NextResponse.json({ received: true, stale: true })
    }
    // Newer Stripe API versions carry the period on the subscription
    // item, not the subscription object; read both.
    const periodEnd =
      unixSecondsToDate(sub.current_period_end) ??
      unixSecondsToDate(sub.items?.data?.[0]?.current_period_end ?? null)

    const isCancellation =
      event.type === 'customer.subscription.deleted' ||
      sub.status === 'canceled' ||
      sub.cancel_at_period_end === true
    if (isCancellation) {
      // Pro runs until the paid period end, then the expiry gate removes
      // it. A deletion with no period end ends the term now; a
      // cancel-at-period-end update with no period end keeps the stored
      // end date rather than inventing one.
      const currentEndsAt = subscriptionEndsAtOf(user)
      const endsAt =
        periodEnd ??
        (event.type === 'customer.subscription.deleted' ? new Date() : currentEndsAt)
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            subscriptionStatus: 'canceled',
            ...(endsAt ? { subscriptionEndsAt: endsAt } : {}),
            ...watermarkFields(user, event),
            updatedAt: new Date(),
          },
        },
      )
      return NextResponse.json({ received: true })
    }
    if (sub.status === 'active') {
      // Renewal / recovery via an update: restore Pro and extend the term
      // to the current period end when that is later than what is stored.
      const currentEndsAt = subscriptionEndsAtOf(user)
      const endsAt =
        periodEnd && (!currentEndsAt || periodEnd.getTime() > currentEndsAt.getTime())
          ? periodEnd
          : currentEndsAt
      if (!endsAt) {
        // An active subscription with no period end anywhere cannot be
        // stored truthfully (active + no endsAt reads as expired), so
        // refuse and let Stripe retry rather than fake the state.
        return NextResponse.json(
          { error: 'Subscription event carried no period end.' },
          { status: 400 },
        )
      }
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            subscriptionStatus: 'active',
            subscriptionPlan: 'pro',
            subscriptionEndsAt: endsAt,
            ...(sub.id ? { stripeSubscriptionId: sub.id } : {}),
            ...(stripeId(sub.customer) ? { stripeCustomerId: stripeId(sub.customer) } : {}),
            ...watermarkFields(user, event),
            updatedAt: new Date(),
          },
        },
      )
      return NextResponse.json({ received: true })
    }
    if (
      sub.status === 'past_due' ||
      sub.status === 'unpaid' ||
      sub.status === 'incomplete' ||
      sub.status === 'incomplete_expired'
    ) {
      if (user.subscriptionPlan !== 'pro') {
        await users.updateOne(
          { _id: user._id },
          { $set: { ...watermarkFields(user, event), updatedAt: new Date() } },
        )
        return NextResponse.json({ received: true })
      }
      await users.updateOne(
        { _id: user._id },
        { $set: { subscriptionStatus: sub.status, ...watermarkFields(user, event), updatedAt: new Date() } },
      )
      return NextResponse.json({ received: true })
    }
    // `trialing`, `paused`, or an unknown status: no Pro state change.
    return NextResponse.json({ received: true })
  }

  if (event.type === 'charge.refunded') {
    const charge = event.data.object as {
      customer?: string | Record<string, unknown> | null
      payment_intent?: string | Record<string, unknown> | null
      amount?: number | null
      amount_refunded?: number | null
    }
    const user = await findUserForStripeIds(db, {
      paymentIntentId: stripeId(charge.payment_intent),
      customerId: stripeId(charge.customer),
    })
    if (!user) {
      // A refund on a charge we never recorded is not ours to act on.
      return NextResponse.json({ received: true })
    }
    if (isStaleEvent(user, event)) {
      return NextResponse.json({ received: true, stale: true })
    }
    const isFullRefund =
      typeof charge.amount === 'number' &&
      charge.amount > 0 &&
      typeof charge.amount_refunded === 'number' &&
      charge.amount_refunded >= charge.amount
    if (!isFullRefund) {
      // Partial refund: the purchase still bought its term.
      return NextResponse.json({ received: true })
    }
    // A refund of a superseded purchase (a newer payment intent is on
    // record) does not claw back the current term.
    const storedIntent = typeof user.stripePaymentIntentId === 'string' ? user.stripePaymentIntentId : null
    const chargeIntent = stripeId(charge.payment_intent)
    if (storedIntent && chargeIntent && storedIntent !== chargeIntent) {
      return NextResponse.json({ received: true })
    }
    const currentEndsAt = subscriptionEndsAtOf(user)
    if (user.subscriptionPlan !== 'pro' || !currentEndsAt) {
      return NextResponse.json({ received: true })
    }
    // Remove the 30 days this purchase bought; stacked purchases keep
    // their remaining paid time.
    const newEndsAt = new Date(currentEndsAt.getTime() - PRO_PLAN_DAYS * 24 * 60 * 60 * 1000)
    const now = new Date()
    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          subscriptionEndsAt: newEndsAt,
          ...(newEndsAt.getTime() <= now.getTime() ? { subscriptionStatus: 'canceled' } : {}),
          ...watermarkFields(user, event),
          updatedAt: now,
        },
      },
    )
    return NextResponse.json({ received: true })
  }

  if (
    event.type === 'charge.dispute.created' ||
    event.type === 'charge.dispute.closed' ||
    event.type === 'charge.dispute.updated'
  ) {
    const dispute = event.data.object as {
      id?: string | null
      charge?: string | Record<string, unknown> | null
      payment_intent?: string | Record<string, unknown> | null
      customer?: string | Record<string, unknown> | null
      amount?: number | null
      status?: string | null
    }
    const disputeId = typeof dispute.id === 'string' && dispute.id ? dispute.id : null
    const user = await findUserForStripeIds(db, {
      paymentIntentId: stripeId(dispute.payment_intent),
      customerId: stripeId(dispute.customer),
    })
    if (!user) {
      // A dispute on a charge we never recorded is not ours to act on;
      // acknowledge it so Stripe does not retry forever.
      return NextResponse.json({ received: true, unmatched: true })
    }
    if (isStaleEvent(user, event)) {
      return NextResponse.json({ received: true, stale: true })
    }
    // A dispute on a superseded purchase (a newer payment intent is on
    // record) must not suspend the current term — same rule as refunds.
    const storedIntent = typeof user.stripePaymentIntentId === 'string' ? user.stripePaymentIntentId : null
    const disputeIntent = stripeId(dispute.payment_intent)
    if (storedIntent && disputeIntent && storedIntent !== disputeIntent) {
      return NextResponse.json({ received: true, superseded: true })
    }

    if (event.type === 'charge.dispute.created') {
      if (user.subscriptionPlan !== 'pro') {
        // Nothing paid to suspend; record the flag only.
        await users.updateOne(
          { _id: user._id },
          {
            $set: {
              ...(disputeId ? { stripeDisputeId: disputeId } : {}),
              stripeDisputeStatus: dispute.status ?? 'needs_response',
              ...watermarkFields(user, event),
              updatedAt: new Date(),
            },
          },
        )
        return NextResponse.json({ received: true })
      }
      // Suspend Pro while the bank decides: status `disputed` is not
      // `active`/`canceled`, so the Pro gate denies. The paid-through
      // date stays stored so a won dispute restores the exact term.
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            subscriptionStatus: 'disputed',
            ...(disputeId ? { stripeDisputeId: disputeId } : {}),
            stripeDisputeStatus: dispute.status ?? 'needs_response',
            ...watermarkFields(user, event),
            updatedAt: new Date(),
          },
        },
      )
      return NextResponse.json({ received: true })
    }

    if (event.type === 'charge.dispute.updated') {
      // Status bookkeeping only; the suspension stands until close.
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            ...(disputeId ? { stripeDisputeId: disputeId } : {}),
            ...(dispute.status ? { stripeDisputeStatus: dispute.status } : {}),
            ...watermarkFields(user, event),
            updatedAt: new Date(),
          },
        },
      )
      return NextResponse.json({ received: true })
    }

    // charge.dispute.closed — status is 'won' or 'lost' (anything else
    // is recorded without inventing an outcome).
    const now = new Date()
    if (dispute.status === 'won') {
      const endsAt = subscriptionEndsAtOf(user)
      const restored = endsAt && endsAt.getTime() > now.getTime() ? 'active' : 'canceled'
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            ...(user.subscriptionStatus === 'disputed' ? { subscriptionStatus: restored } : {}),
            ...watermarkFields(user, event),
            updatedAt: now,
          },
          $unset: { stripeDisputeId: '', stripeDisputeStatus: '' },
        },
      )
      return NextResponse.json({ received: true })
    }
    if (dispute.status === 'lost') {
      // The money went back to the bank: remove the 30 days this
      // purchase bought, like a full refund. Stacked paid time from
      // other purchases keeps running.
      const currentEndsAt = subscriptionEndsAtOf(user)
      if (user.subscriptionPlan !== 'pro' || !currentEndsAt) {
        await users.updateOne(
          { _id: user._id },
          {
            $set: { ...watermarkFields(user, event), updatedAt: now },
            $unset: { stripeDisputeId: '', stripeDisputeStatus: '' },
          },
        )
        return NextResponse.json({ received: true })
      }
      const newEndsAt = new Date(currentEndsAt.getTime() - PRO_PLAN_DAYS * 24 * 60 * 60 * 1000)
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            subscriptionEndsAt: newEndsAt,
            subscriptionStatus: newEndsAt.getTime() > now.getTime() ? 'active' : 'canceled',
            ...watermarkFields(user, event),
            updatedAt: now,
          },
          $unset: { stripeDisputeId: '', stripeDisputeStatus: '' },
        },
      )
      return NextResponse.json({ received: true })
    }
    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          ...(dispute.status ? { stripeDisputeStatus: dispute.status } : {}),
          ...watermarkFields(user, event),
          updatedAt: now,
        },
      },
    )
    return NextResponse.json({ received: true })
  }

  // `checkout.session.async_payment_failed` and every other event type:
  // nothing was paid and no subscription state changes.
  return NextResponse.json({ received: true })
}

/** A Stripe id field is a string id, or an expanded object carrying one. */
function stripeId(value: string | Record<string, unknown> | null | undefined): string | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.id === 'string') return value.id
  return null
}

/** Stripe unix-seconds timestamps to Date, or null when absent/invalid. */
function unixSecondsToDate(value: number | null | undefined): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const d = new Date(value * 1000)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * True when this lifecycle event was created before the last event
 * already applied to the user. Equal timestamps are processed (distinct
 * events can share a second; only strictly older is provably stale).
 */
function isStaleEvent(user: StripeUser, event: StripeEvent): boolean {
  const watermark = typeof user.stripeLastEventAt === 'number' ? user.stripeLastEventAt : null
  return (
    watermark !== null &&
    typeof event.created === 'number' &&
    Number.isFinite(event.created) &&
    event.created < watermark
  )
}

/** The watermark fields to store when applying an event to a user. */
function watermarkFields(user: StripeUser, event: StripeEvent): Record<string, unknown> {
  if (typeof event.created !== 'number' || !Number.isFinite(event.created)) return {}
  const watermark = typeof user.stripeLastEventAt === 'number' ? user.stripeLastEventAt : 0
  return { stripeLastEventAt: Math.max(watermark, event.created) }
}

/**
 * Find the user a lifecycle event belongs to by stored Stripe ids only:
 * subscription id, then payment-intent id, then customer id. Never by
 * email — an email match could upgrade or pause a different account.
 */
async function findUserForStripeIds(
  db: Awaited<ReturnType<typeof getDb>>,
  ids: {
    subscriptionId?: string | null
    customerId?: string | null
    paymentIntentId?: string | null
  },
): Promise<StripeUser | null> {
  const users = db.collection('users')
  if (ids.subscriptionId) {
    const bySub = await users.findOne({ stripeSubscriptionId: ids.subscriptionId })
    if (bySub) return bySub as StripeUser
  }
  if (ids.paymentIntentId) {
    const byIntent = await users.findOne({ stripePaymentIntentId: ids.paymentIntentId })
    if (byIntent) return byIntent as StripeUser
  }
  if (ids.customerId) {
    const byCustomer = await users.findOne({ stripeCustomerId: ids.customerId })
    if (byCustomer) return byCustomer as StripeUser
  }
  return null
}
