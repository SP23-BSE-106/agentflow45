/**
 * Billing honesty tests (Lane 5/7, "fix everything" audit round).
 *
 * The bug class: silent wrong behaviour, fake success, labels that do not
 * match the truth, swallowed errors, UI claiming paid when not.
 *
 * Covered here (synthetic payloads + stubbed Stripe only, no live calls):
 * - One paid checkout session grants Pro exactly once, whichever path
 *   (webhook / verify-session) runs first, and a second distinct purchase
 *   stacks 30 days on the remaining term instead of shortening it.
 * - A webhook whose grant failed is retryable: the dedupe marker must not
 *   swallow Stripe's retry of a paid event.
 * - Checkout binding: metadata names the buyer; an email fallback must
 *   never upgrade a different account.
 * - Exact price / completed status / livemode are enforced on grants.
 * - Out-of-order lifecycle events do not resurrect or kill Pro wrongly;
 *   cancel-at-period-end and subscription-item period ends are read.
 * - Refunds revoke; payment failure on a non-Pro row changes nothing.
 * - Plan resolution, cap logic (deleting frees a slot), metering amounts,
 *   billing-summary status/notice truth, Stripe key-mode fail-closed,
 *   and billing-UI copy that must not claim unlimited/active when not.
 *
 * Runs standalone (`node tests/phase3/cases/billing-honesty.cjs` after
 * `tsc -p tests/phase3/tsconfig.json`) and registers with the harness if
 * required from run.cjs.
 */
'use strict'

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const fs = require('node:fs')
const path = require('node:path')
const { test, run, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const stripeFake = require('../fakes/stripe.cjs')

const webhook = require('@/app/api/payments/webhook/handler')
const checkout = require('@/app/api/payments/checkout/handler')
const verifySession = require('@/app/api/payments/verify-session/handler')
const billingRoute = require('@/app/api/billing/handler')
const payments = require('@/lib/payments')
const { PLANS, planForUser } = require('@/lib/billing/plans')
const { checkEntitlement, usageSummary, subscriptionNotice } = require('@/lib/billing/entitlements')
const { recordUsage, getMonthlyUsage, countAgents } = require('@/lib/billing/metering')

const DAY = 24 * 60 * 60 * 1000
const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID

async function seedUser(id, overrides = {}) {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(id),
    email: id === USER_A ? 'a@example.com' : 'b@example.com',
    subscriptionPlan: 'free_trial',
    subscriptionStatus: 'trialing',
    trialEndsAt: new Date(Date.now() + 30 * DAY),
    createdAt: new Date(Date.now() - 5 * DAY),
    ...overrides,
  })
  return id
}

async function getUser(id) {
  return dbFake.__db.collection('users').findOne({ _id: new ObjectId(id) })
}

function paidSession(overrides = {}) {
  return {
    id: 'cs_honesty_1',
    mode: 'payment',
    payment_status: 'paid',
    status: 'complete',
    amount_total: 1900,
    currency: 'usd',
    customer: 'cus_honesty_1',
    subscription: null,
    payment_intent: 'pi_honesty_1',
    metadata: { userId: USER_A, userEmail: 'a@example.com' },
    ...overrides,
  }
}

async function postWebhook(event) {
  const payload = JSON.stringify(event)
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  const request = new Request('http://localhost:3000/api/payments/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': stripeFake.__signPayload(payload, secret),
    },
    body: payload,
  })
  return webhook.POST(request)
}

function checkoutEvent(id, sessionOverrides = {}, eventOverrides = {}) {
  return {
    id,
    type: 'checkout.session.completed',
    created: Math.floor(Date.now() / 1000),
    data: { object: paidSession(sessionOverrides) },
    ...eventOverrides,
  }
}

async function postVerify(sessionId) {
  return verifySession.POST(
    req('http://localhost:3000/api/payments/verify-session', { body: { sessionId } }),
  )
}

function assertEndsInAbout(user, days, label) {
  const diff = user.subscriptionEndsAt.getTime() - Date.now()
  assert.ok(
    Math.abs(diff - days * DAY) < 60 * 1000,
    `${label}: endsAt is ${(diff / DAY).toFixed(2)} days out, expected about ${days}`,
  )
}

// ---------------------------------------------------------------- grants

test('billing honesty: webhook then verify-session grants one session once', async () => {
  await seedUser(USER_A)
  stripeFake.__seedSession(paidSession())
  const wh = await postWebhook(checkoutEvent('evt_honesty_wh_first'))
  assert.strictEqual(wh.status, 200, JSON.stringify(await readJson(wh)))
  const afterWebhook = await getUser(USER_A)
  assertEndsInAbout(afterWebhook, 30, 'after webhook')
  // Simulate the return-path verify arriving 29 days later (saved link):
  // it must not mint a fresh 30 days for the same paid session.
  const aged = new Date(Date.now() + DAY)
  await dbFake.__db.collection('users').updateOne(
    { _id: new ObjectId(USER_A) },
    { $set: { subscriptionEndsAt: aged } },
  )

  const verify = await postVerify('cs_honesty_1')
  assert.strictEqual(verify.status, 200, JSON.stringify(await readJson(verify)))
  const afterVerify = await getUser(USER_A)
  assert.strictEqual(
    afterVerify.subscriptionEndsAt.getTime(),
    aged.getTime(),
    'verify-session extended a session the webhook already granted',
  )
})

test('billing honesty: verify-session then webhook grants one session once', async () => {
  await seedUser(USER_A)
  stripeFake.__seedSession(paidSession())
  const verify = await postVerify('cs_honesty_1')
  assert.strictEqual(verify.status, 200, JSON.stringify(await readJson(verify)))
  const afterVerify = await getUser(USER_A)
  assertEndsInAbout(afterVerify, 30, 'after verify')
  // Simulate a delayed webhook retry 29 days later for the same session.
  const aged = new Date(Date.now() + DAY)
  await dbFake.__db.collection('users').updateOne(
    { _id: new ObjectId(USER_A) },
    { $set: { subscriptionEndsAt: aged } },
  )

  const wh = await postWebhook(checkoutEvent('evt_honesty_verify_first'))
  assert.strictEqual(wh.status, 200, JSON.stringify(await readJson(wh)))
  const afterWebhook = await getUser(USER_A)
  assert.strictEqual(
    afterWebhook.subscriptionEndsAt.getTime(),
    aged.getTime(),
    'webhook extended a session verify-session already granted',
  )
})

test('billing honesty: a second distinct purchase stacks 30 days', async () => {
  await seedUser(USER_A)
  stripeFake.__seedSession(paidSession({ id: 'cs_honesty_a' }))
  stripeFake.__seedSession(paidSession({ id: 'cs_honesty_b' }))
  assert.strictEqual((await postVerify('cs_honesty_a')).status, 200)
  assert.strictEqual((await postVerify('cs_honesty_b')).status, 200)
  const user = await getUser(USER_A)
  assertEndsInAbout(user, 60, 'two purchases')
})

test('billing honesty: buying again never shortens a longer paid term', async () => {
  await seedUser(USER_A, {
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(Date.now() + 90 * DAY),
  })
  stripeFake.__seedSession(paidSession())
  assert.strictEqual((await postVerify('cs_honesty_1')).status, 200)
  const user = await getUser(USER_A)
  assertEndsInAbout(user, 120, 'purchase on top of 90 remaining days')
})

test('billing honesty: a failed webhook grant stays retryable', async () => {
  // Paid event arrives before the user row exists (or the grant otherwise
  // fails): Stripe retries the same event id, and the retry must grant.
  const event = checkoutEvent('evt_honesty_retry')
  const first = await postWebhook(event)
  assert.strictEqual(first.status, 400)
  await seedUser(USER_A)
  const retry = await postWebhook(event)
  assert.strictEqual(retry.status, 200, JSON.stringify(await readJson(retry)))
  const user = await getUser(USER_A)
  assert.strictEqual(user.subscriptionPlan, 'pro', 'retry of a paid event granted nothing')
})

test('billing honesty: verify-session for a missing account stays retryable', async () => {
  stripeFake.__seedSession(paidSession())
  const first = await postVerify('cs_honesty_1')
  assert.strictEqual(first.status, 404)
  await seedUser(USER_A)
  const retry = await postVerify('cs_honesty_1')
  assert.strictEqual(retry.status, 200, JSON.stringify(await readJson(retry)))
  assert.strictEqual((await getUser(USER_A)).subscriptionPlan, 'pro')
})

test('billing honesty: checkout for user A never upgrades user B by email', async () => {
  // Metadata names A (whose row is gone); the payer email is B's. The old
  // email fallback upgraded B. Binding must win over email.
  await seedUser(USER_B)
  const res = await postWebhook(
    checkoutEvent('evt_honesty_binding', {
      metadata: { userId: USER_A, userEmail: 'b@example.com' },
      customer_details: { email: 'b@example.com' },
      customer_email: 'b@example.com',
    }),
  )
  assert.strictEqual(res.status, 400)
  assert.notStrictEqual((await getUser(USER_B)).subscriptionPlan, 'pro')
})

test('billing honesty: checkout without account metadata grants nothing', async () => {
  await seedUser(USER_B)
  const res = await postWebhook(
    checkoutEvent('evt_honesty_no_metadata', {
      metadata: {},
      customer_details: { email: 'b@example.com' },
      customer_email: 'b@example.com',
    }),
  )
  assert.strictEqual(res.status, 400)
  assert.notStrictEqual((await getUser(USER_B)).subscriptionPlan, 'pro')
})

test('billing honesty: overpaid, incomplete and live-mode sessions grant nothing here', async () => {
  await seedUser(USER_A)
  stripeFake.__seedSession(paidSession({ id: 'cs_honesty_over', amount_total: 3800 }))
  assert.notStrictEqual((await postVerify('cs_honesty_over')).status, 200, 'overpaid session granted')
  stripeFake.__seedSession(paidSession({ id: 'cs_honesty_open', status: 'open' }))
  assert.notStrictEqual((await postVerify('cs_honesty_open')).status, 200, 'incomplete session granted')
  // Tests run non-production: a live-mode session is the wrong mode.
  stripeFake.__seedSession(paidSession({ id: 'cs_honesty_live', livemode: true }))
  assert.notStrictEqual((await postVerify('cs_honesty_live')).status, 200, 'live-mode session granted in test mode')
  assert.notStrictEqual((await getUser(USER_A)).subscriptionPlan, 'pro')

  const wh = await postWebhook(checkoutEvent('evt_honesty_live', {}, { livemode: true }))
  assert.strictEqual(wh.status, 400, 'live-mode webhook accepted in test mode')
  assert.notStrictEqual((await getUser(USER_A)).subscriptionPlan, 'pro')
})

test('billing honesty: verify-session replay does not claim Pro is active after expiry', async () => {
  await seedUser(USER_A)
  stripeFake.__seedSession(paidSession())
  assert.strictEqual((await postVerify('cs_honesty_1')).status, 200)
  // Term lapses; a replay of the old session link must say so plainly.
  await dbFake.__db.collection('users').updateOne(
    { _id: new ObjectId(USER_A) },
    { $set: { subscriptionEndsAt: new Date(Date.now() - DAY) } },
  )
  const replay = await postVerify('cs_honesty_1')
  const body = await readJson(replay)
  assert.strictEqual(replay.status, 200)
  assert.ok(!/access is active/i.test(body.message), `replay claimed active: ${body.message}`)
  assert.ok(/not active|has ended|expired/i.test(body.message), `replay not plain: ${body.message}`)
  const user = await getUser(USER_A)
  assert.ok(user.subscriptionEndsAt.getTime() < Date.now(), 'replay re-granted an expired term')
})

test('billing honesty: verify-session rejects a non-string session id with 400', async () => {
  const res = await verifySession.POST(
    req('http://localhost:3000/api/payments/verify-session', { body: { sessionId: { $gt: '' } } }),
  )
  assert.strictEqual(res.status, 400)
})

// ------------------------------------------------------------- lifecycle

async function seedPro(overrides = {}) {
  await seedUser(USER_A, {
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(Date.now() + 30 * DAY),
    stripeCustomerId: 'cus_honesty_1',
    stripeSubscriptionId: 'sub_honesty_1',
    ...overrides,
  })
}

test('billing honesty: stale subscription update does not resurrect a canceled Pro', async () => {
  await seedPro()
  const nowSec = Math.floor(Date.now() / 1000)
  const deleted = await postWebhook({
    id: 'evt_honesty_deleted',
    type: 'customer.subscription.deleted',
    created: nowSec,
    data: {
      object: {
        id: 'sub_honesty_1',
        customer: 'cus_honesty_1',
        status: 'canceled',
        current_period_end: nowSec - 60,
      },
    },
  })
  assert.strictEqual(deleted.status, 200)
  assert.strictEqual(payments.isProActive(await getUser(USER_A)), false)

  const stale = await postWebhook({
    id: 'evt_honesty_stale_active',
    type: 'customer.subscription.updated',
    created: nowSec - 3600,
    data: {
      object: {
        id: 'sub_honesty_1',
        customer: 'cus_honesty_1',
        status: 'active',
        current_period_end: nowSec + 30 * 24 * 3600,
      },
    },
  })
  assert.strictEqual(stale.status, 200)
  const user = await getUser(USER_A)
  assert.strictEqual(user.subscriptionStatus, 'canceled', 'stale update overwrote the cancellation')
  assert.strictEqual(payments.isProActive(user), false)
})

test('billing honesty: stale payment failure does not pause a paid Pro', async () => {
  await seedPro()
  const nowSec = Math.floor(Date.now() / 1000)
  const paid = await postWebhook({
    id: 'evt_honesty_paid',
    type: 'invoice.payment_succeeded',
    created: nowSec,
    data: {
      object: {
        subscription: 'sub_honesty_1',
        customer: 'cus_honesty_1',
        amount_paid: 1900,
        currency: 'usd',
        period_end: nowSec + 30 * 24 * 3600,
      },
    },
  })
  assert.strictEqual(paid.status, 200)
  const staleFail = await postWebhook({
    id: 'evt_honesty_stale_fail',
    type: 'invoice.payment_failed',
    created: nowSec - 3600,
    data: { object: { subscription: 'sub_honesty_1', customer: 'cus_honesty_1' } },
  })
  assert.strictEqual(staleFail.status, 200)
  assert.strictEqual((await getUser(USER_A)).subscriptionStatus, 'active')
})

test('billing honesty: subscription.deleted cancels even if the object says active', async () => {
  await seedPro()
  const res = await postWebhook({
    id: 'evt_honesty_deleted_active',
    type: 'customer.subscription.deleted',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: 'sub_honesty_1',
        customer: 'cus_honesty_1',
        status: 'active',
        current_period_end: Math.floor((Date.now() + 10 * DAY) / 1000),
      },
    },
  })
  assert.strictEqual(res.status, 200)
  const user = await getUser(USER_A)
  assert.strictEqual(user.subscriptionStatus, 'canceled')
  assert.strictEqual(payments.isProActive(user), true, 'paid-up cancellation keeps Pro to period end')
})

test('billing honesty: cancel-at-period-end is stored as canceled with the end date', async () => {
  await seedPro()
  const periodEnd = Math.floor((Date.now() + 12 * DAY) / 1000)
  const res = await postWebhook({
    id: 'evt_honesty_cancel_at_end',
    type: 'customer.subscription.updated',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: 'sub_honesty_1',
        customer: 'cus_honesty_1',
        status: 'active',
        cancel_at_period_end: true,
        // Newer Stripe API versions carry the period on the item, not the
        // subscription object.
        items: { data: [{ current_period_end: periodEnd }] },
      },
    },
  })
  assert.strictEqual(res.status, 200)
  const user = await getUser(USER_A)
  assert.strictEqual(user.subscriptionStatus, 'canceled')
  assert.ok(Math.abs(user.subscriptionEndsAt.getTime() - periodEnd * 1000) < 2000)
  const notice = subscriptionNotice(user)
  assert.ok(notice && notice.includes('ends on'), `notice: ${notice}`)
})

test('billing honesty: payment failure on a non-Pro row changes nothing', async () => {
  await seedUser(USER_A, { stripeCustomerId: 'cus_honesty_1' })
  const res = await postWebhook({
    id: 'evt_honesty_fail_free',
    type: 'invoice.payment_failed',
    created: Math.floor(Date.now() / 1000),
    data: { object: { subscription: 'sub_unknown', customer: 'cus_honesty_1' } },
  })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await getUser(USER_A)).subscriptionStatus, 'trialing')
})

test('billing honesty: invoice matched only by email grants nothing', async () => {
  await seedUser(USER_B)
  const res = await postWebhook({
    id: 'evt_honesty_invoice_email',
    type: 'invoice.payment_succeeded',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        subscription: 'sub_not_ours',
        customer: 'cus_not_ours',
        customer_email: 'b@example.com',
        amount_paid: 1900,
        currency: 'usd',
        period_end: Math.floor((Date.now() + 30 * DAY) / 1000),
      },
    },
  })
  assert.strictEqual(res.status, 400)
  assert.notStrictEqual((await getUser(USER_B)).subscriptionPlan, 'pro')
})

test('billing honesty: full refund revokes Pro, partial refund does not', async () => {
  await seedPro({ stripePaymentIntentId: 'pi_honesty_1' })
  const partial = await postWebhook({
    id: 'evt_honesty_refund_partial',
    type: 'charge.refunded',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        customer: 'cus_honesty_1',
        payment_intent: 'pi_honesty_1',
        amount: 1900,
        amount_refunded: 500,
      },
    },
  })
  assert.strictEqual(partial.status, 200)
  assert.strictEqual(payments.isProActive(await getUser(USER_A)), true)

  const full = await postWebhook({
    id: 'evt_honesty_refund_full',
    type: 'charge.refunded',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        customer: 'cus_honesty_1',
        payment_intent: 'pi_honesty_1',
        amount: 1900,
        amount_refunded: 1900,
      },
    },
  })
  assert.strictEqual(full.status, 200)
  const user = await getUser(USER_A)
  assert.strictEqual(payments.isProActive(user), false, 'refunded user kept Pro')
  assert.strictEqual(user.subscriptionStatus, 'canceled')
})

test('billing honesty: malformed signed webhook is a plain 400, grants nothing', async () => {
  await seedUser(USER_A)
  const res = await postWebhook({ id: 'evt_honesty_malformed' })
  assert.strictEqual(res.status, 400)
  assert.notStrictEqual((await getUser(USER_A)).subscriptionPlan, 'pro')
})

test('billing honesty: async payment failure acknowledges with no state change', async () => {
  await seedUser(USER_A)
  const res = await postWebhook({
    id: 'evt_honesty_async_failed',
    type: 'checkout.session.async_payment_failed',
    created: Math.floor(Date.now() / 1000),
    data: { object: paidSession({ payment_status: 'unpaid', status: 'complete' }) },
  })
  assert.strictEqual(res.status, 200)
  assert.notStrictEqual((await getUser(USER_A)).subscriptionPlan, 'pro')
})

// -------------------------------------------------------------- checkout

test('billing honesty: checkout binds the caller, promo codes off, fixed price', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await checkout.POST(
    req('http://localhost:3000/api/payments/checkout', { body: { mode: 'subscription' } }),
  )
  assert.strictEqual(res.status, 200, JSON.stringify(await readJson(res)))
  const created = stripeFake.__createdSessions()
  assert.strictEqual(created.length, 1)
  const params = created[0].params
  assert.strictEqual(params.allow_promotion_codes, false)
  assert.strictEqual(params.mode, 'payment')
  assert.strictEqual(params.metadata.userId, USER_A)
  assert.strictEqual(params.line_items[0].price_data.unit_amount, payments.PRO_PRICE_CENTS)
  assert.ok(params.success_url.includes('/dashboard/payment?session_id={CHECKOUT_SESSION_ID}'))
  assert.ok(params.cancel_url.includes('/dashboard/payment?canceled=true'))
})

test('billing honesty: production checkout refuses a plain-http return origin', async () => {
  jwtFake.__setToken('tok-user-a')
  const prevDomain = process.env.DOMAIN
  const prevEnv = process.env.NODE_ENV
  process.env.DOMAIN = 'http://agentflow.example'
  process.env.NODE_ENV = 'production'
  try {
    const res = await checkout.POST(
      req('http://localhost:3000/api/payments/checkout', { body: {} }),
    )
    assert.strictEqual(res.status, 500)
    assert.strictEqual(stripeFake.__createdSessions().length, 0)
  } finally {
    if (prevDomain === undefined) delete process.env.DOMAIN
    else process.env.DOMAIN = prevDomain
    if (prevEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevEnv
  }
})

test('billing honesty: checkout with no Stripe URL is an error, not fake success', async () => {
  jwtFake.__setToken('tok-user-a')
  const sessions = stripeFake.getStripe().checkout.sessions
  const originalCreate = sessions.create
  sessions.create = async () => ({ id: 'cs_no_url', url: null })
  try {
    const res = await checkout.POST(
      req('http://localhost:3000/api/payments/checkout', { body: {} }),
    )
    assert.ok(res.status >= 500, `answered ${res.status}`)
    const body = await readJson(res)
    assert.ok(body.error, 'no plain error in body')
  } finally {
    sessions.create = originalCreate
  }
})

test('billing honesty: Stripe key mode fails closed against NODE_ENV', async () => {
  // Load the REAL compiled stripe module (the hooks only fake the
  // '@/lib/stripe' specifier), fresh per case. Fixture keys are synthetic
  // and assembled so no line looks like a real key assignment.
  const stripePath = path.join(__dirname, '..', 'out', 'src', 'lib', 'stripe.js')
  const prevKey = process.env.STRIPE_SECRET_KEY
  const prevEnv = process.env.NODE_ENV
  const cases = [
    { env: 'production', key: 'sk_' + 'test_' + 'fixture', ok: false },
    { env: 'production', key: 'sk_' + 'live_' + 'fixture', ok: true },
    { env: 'development', key: 'sk_' + 'live_' + 'fixture', ok: false },
    { env: 'development', key: 'sk_' + 'test_' + 'fixture', ok: true },
    { env: 'production', key: 'not-a-stripe-key', ok: false },
  ]
  try {
    for (const c of cases) {
      delete require.cache[require.resolve(stripePath)]
      process.env.NODE_ENV = c.env
      process.env.STRIPE_SECRET_KEY = c.key
      const mod = require(stripePath)
      if (c.ok) {
        assert.ok(mod.getStripe(), `${c.env} + matching key should build a client`)
      } else {
        assert.throws(() => mod.getStripe(), /mode|live|test/i, `${c.env} + wrong-mode key must refuse`)
      }
    }
  } finally {
    delete require.cache[require.resolve(stripePath)]
    if (prevKey === undefined) delete process.env.STRIPE_SECRET_KEY
    else process.env.STRIPE_SECRET_KEY = prevKey
    if (prevEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevEnv
  }
})

// ------------------------------------------------- plans, caps, summary

test('billing honesty: plan price and limits agree with the charge and the copy', async () => {
  assert.strictEqual(PLANS.pro.priceCentsPer30Days, payments.PRO_PRICE_CENTS)
  assert.strictEqual(PLANS.free.limits.agents, 10)
  assert.strictEqual(PLANS.free.limits.kbDocuments, 25)
  assert.strictEqual(planForUser({ subscriptionPlan: 'pro', subscriptionStatus: 'past_due', subscriptionEndsAt: new Date(Date.now() + DAY) }), 'free')
})

test('billing honesty: cap logic — 11th agent refused plainly, deleting frees a slot', async () => {
  for (let i = 0; i < 10; i += 1) {
    await dbFake.__db.collection('agents').insertOne({ _id: new ObjectId(), userId: USER_A, name: `a${i}` })
  }
  const denied = checkEntitlement('free', 'agent', await countAgents(dbFake.__db, USER_A))
  assert.strictEqual(denied.allowed, false)
  assert.ok(denied.reason.includes('10 agents'), denied.reason)
  const one = await dbFake.__db.collection('agents').findOne({ userId: USER_A })
  await dbFake.__db.collection('agents').deleteOne({ _id: one._id })
  const allowed = checkEntitlement('free', 'agent', await countAgents(dbFake.__db, USER_A))
  assert.strictEqual(allowed.allowed, true, 'deleting an agent did not free a slot')
})

test('billing honesty: entitlement and usage never report NaN', async () => {
  const denied = checkEntitlement('free', 'agent', Number.NaN)
  assert.strictEqual(denied.allowed, false)
  assert.ok(!/NaN/.test(denied.reason), denied.reason)
  const summary = usageSummary('free', { runsUsed: Number.NaN, agents: 1, kbDocuments: 2 })
  assert.strictEqual(summary.runs.used, 0)
})

test('billing honesty: metering sums amounts, not just rows', async () => {
  await recordUsage(dbFake.__db, { userId: USER_A, kind: 'run', amount: 3 })
  await recordUsage(dbFake.__db, { userId: USER_A, kind: 'run' })
  const usage = await getMonthlyUsage(dbFake.__db, { userId: USER_A })
  assert.strictEqual(usage.runs, 4)
})

test('billing honesty: effective status — expired trial and non-Pro active are not active', async () => {
  const now = new Date()
  assert.strictEqual(
    payments.effectiveSubscriptionStatus(
      { subscriptionPlan: 'free_trial', subscriptionStatus: 'trialing', trialEndsAt: new Date(now.getTime() - DAY) },
      now,
    ),
    'expired',
  )
  assert.strictEqual(
    payments.effectiveSubscriptionStatus(
      { subscriptionPlan: 'free_trial', subscriptionStatus: 'active', trialEndsAt: new Date(now.getTime() + DAY) },
      now,
    ),
    'trialing',
  )
})

test('billing honesty: summary reports expired Pro as expired with a plain notice', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedUser(USER_A, {
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(Date.now() - 2 * DAY),
  })
  const res = await billingRoute.GET(req('http://localhost:3000/api/billing', { method: 'GET' }))
  assert.strictEqual(res.status, 200)
  const body = await readJson(res)
  assert.strictEqual(body.plan, 'free')
  assert.strictEqual(body.subscription.status, 'expired', `status: ${body.subscription.status}`)
  assert.ok(body.subscription.notice && /ended/.test(body.subscription.notice), `notice: ${body.subscription.notice}`)
})

test('billing honesty: past-due notice states Free limits apply; non-Pro gets no Pro notice', async () => {
  const notice = subscriptionNotice({ subscriptionPlan: 'pro', subscriptionStatus: 'past_due' })
  assert.ok(/Free limits/.test(notice), notice)
  assert.strictEqual(
    subscriptionNotice({ subscriptionPlan: 'free_trial', subscriptionStatus: 'past_due' }),
    null,
  )
})

test('billing honesty: billing UI copy does not claim unlimited or unlocked access', async () => {
  const root = path.join(__dirname, '..', '..', '..')
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
  const section = read('src/components/billing/BillingSection.tsx')
  const banner = read('src/components/billing/TrialBanner.tsx')
  const modal = read('src/components/billing/ExpirationLockModal.tsx')
  assert.ok(!/Unlimited Access/.test(section), 'Pro card still claims unlimited access')
  assert.ok(!/Faster running/.test(section), 'Pro card still claims faster running')
  assert.ok(!/New features every month/.test(section), 'Pro card still promises monthly features')
  assert.ok(/PLANS/.test(section), 'BillingSection numbers are not derived from PLANS')
  assert.ok(!/Full access is unlocked/.test(banner), 'banner still claims unlocked access for pending payment')
  assert.ok(!/pending_approval/.test(modal) || !/setIsExpired\(false\)[\s\S]{0,80}pending/.test(modal), 'modal still unlocks on pending_approval')
})

if (require.main === module) {
  run()
}
