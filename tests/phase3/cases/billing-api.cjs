/**
 * Billing API tests (AF-020).
 *
 * GET /api/billing: login-only, owner-only,
 * usage vs limits for the month. The last two tests bridge the
 * EXISTING signed Stripe webhook (stripe.cjs / subscription.cjs own
 * the webhook contract itself) to this route: after a signed payment
 * failure / cancellation, the billing summary must show the past-due /
 * ends-at-period-end notice — the webhook writes the state, billing
 * reads it. No real Stripe call, no real key anywhere.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const stripeFake = require('../fakes/stripe.cjs')

const billingRoute = require('@/app/api/billing/handler')
const webhook = require('@/app/api/payments/webhook/handler')
const { recordUsage } = require('@/lib/billing/metering')

const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID
const DAY = 24 * 60 * 60 * 1000

function asUserA() {
  jwtFake.__setToken('tok-user-a')
}
function asGuest() {
  jwtFake.__setToken(null)
}

async function seedUser(userId, overrides = {}) {
  const now = Date.now()
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(userId),
    email: userId === USER_A ? 'a@example.com' : 'b@example.com',
    subscriptionPlan: 'free',
    subscriptionStatus: 'trialing',
    trialEndsAt: new Date(now + 30 * DAY),
    createdAt: new Date(now - 5 * DAY),
    ...overrides,
  })
}

async function getBilling(url = 'http://localhost:3000/api/billing') {
  return billingRoute.GET(req(url, { method: 'GET' }))
}

async function postWebhook(event) {
  const payload = JSON.stringify(event)
  // Sign with the secret the harness sets for this run (the same one the
  // handler reads) — never hardcode a webhook secret in a test file.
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

test('billing: guest gets 401, never another user\'s numbers', async () => {
  asGuest()
  const res = await getBilling()
  assert.strictEqual(res.status, 401)
  const body = await readJson(res)
  assert.strictEqual(body.error, 'Log in to use this part.')
})

test('billing: an invalid session token gets 401', async () => {
  jwtFake.__setToken('tok-nope')
  const res = await getBilling()
  assert.strictEqual(res.status, 401)
})

test('billing: a user with no row gets 404', async () => {
  asUserA()
  const res = await getBilling()
  assert.strictEqual(res.status, 404)
})

test('billing: free user sees plan, limits and zero usage', async () => {
  asUserA()
  await seedUser(USER_A)
  const res = await getBilling()
  assert.strictEqual(res.status, 200)
  const body = await readJson(res)
  assert.strictEqual(body.plan, 'free')
  assert.deepStrictEqual(body.limits, { runsPerMonth: 100, agents: 10, kbDocuments: 25 })
  assert.deepStrictEqual(body.usage.runs, { used: 0, limit: 100 })
  assert.deepStrictEqual(body.usage.agents, { used: 0, limit: 10 })
  assert.deepStrictEqual(body.usage.kbDocuments, { used: 0, limit: 25 })
  assert.strictEqual(body.subscription.notice, null)
  assert.ok(!('teamId' in body), 'no team scope in billing summary')
})

test('billing: usage counts only the caller\'s rows', async () => {
  asUserA()
  await seedUser(USER_A)
  await seedUser(USER_B)
  await recordUsage(dbFake.__db, { userId: USER_A, kind: 'run' })
  await recordUsage(dbFake.__db, { userId: USER_A, kind: 'run' })
  await recordUsage(dbFake.__db, { userId: USER_B, kind: 'run' })
  await recordUsage(dbFake.__db, { userId: USER_B, kind: 'run' })
  await recordUsage(dbFake.__db, { userId: USER_B, kind: 'run' })
  await recordUsage(dbFake.__db, { userId: USER_B, kind: 'run' })
  await recordUsage(dbFake.__db, { userId: USER_B, kind: 'run' })
  await dbFake.__db.collection('agents').insertOne({ _id: new ObjectId(), userId: USER_A, name: 'a1' })
  await dbFake.__db.collection('agents').insertOne({ _id: new ObjectId(), userId: USER_B, name: 'b1' })
  await dbFake.__db.collection('agents').insertOne({ _id: new ObjectId(), userId: USER_B, name: 'b2' })
  const res = await getBilling()
  const body = await readJson(res)
  assert.deepStrictEqual(body.usage.runs, { used: 2, limit: 100 })
  assert.deepStrictEqual(body.usage.agents, { used: 1, limit: 10 })
})

test('billing: a Pro user sees the Pro plan and limits', async () => {
  asUserA()
  const now = Date.now()
  await seedUser(USER_A, {
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(now + 20 * DAY),
  })
  const res = await getBilling()
  const body = await readJson(res)
  assert.strictEqual(body.plan, 'pro')
  assert.deepStrictEqual(body.usage.runs, { used: 0, limit: 5000 })
  assert.deepStrictEqual(body.usage.agents, { used: 0, limit: 100 })
  assert.strictEqual(body.subscription.status, 'active')
})

test('billing: usage at the run limit shows 100 of 100', async () => {
  asUserA()
  await seedUser(USER_A)
  for (let i = 0; i < 100; i += 1) {
    await recordUsage(dbFake.__db, { userId: USER_A, kind: 'run' })
  }
  const res = await getBilling()
  const body = await readJson(res)
  assert.deepStrictEqual(body.usage.runs, { used: 100, limit: 100 })
})

test('billing: historical team-scoped usage rows still count for the user; teamId param is ignored', async () => {
  asUserA()
  await seedUser(USER_A)
  // Rows written before Teams was removed may carry a legacy teamId.
  await dbFake.__db.collection('usage_records').insertOne({
    userId: USER_A, teamId: new ObjectId().toString(), kind: 'run', amount: 1,
    month: new Date().toISOString().slice(0, 7), createdAt: new Date(),
  })
  await recordUsage(dbFake.__db, { userId: USER_A, kind: 'run' })
  const res = await getBilling(`http://localhost:3000/api/billing?teamId=${new ObjectId().toString()}`)
  assert.strictEqual(res.status, 200)
  const body = await readJson(res)
  assert.deepStrictEqual(body.usage.runs, { used: 2, limit: 100 })
  assert.ok(!('teamSeats' in body.usage), 'no team seats in usage')
})

test('billing: after a signed payment failure the summary shows past due', async () => {
  asUserA()
  const now = Date.now()
  await seedUser(USER_A, {
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(now + 20 * DAY),
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  })
  const res = await postWebhook({
    id: 'evt_bill_fail_1',
    type: 'invoice.payment_failed',
    data: {
      object: {
        customer: 'cus_test_1',
        subscription: 'sub_test_1',
        customer_email: 'a@example.com',
      },
    },
  })
  assert.strictEqual(res.status, 200)
  const summary = await readJson(await getBilling())
  assert.strictEqual(summary.plan, 'free')
  assert.strictEqual(summary.subscription.status, 'past_due')
  assert.ok(summary.subscription.notice.includes('payment failed'), summary.subscription.notice)
  assert.ok(summary.subscription.notice.includes('Pro is paused'), summary.subscription.notice)
})

test('billing: after a signed cancellation the summary shows Pro until period end', async () => {
  asUserA()
  const now = Date.now()
  await seedUser(USER_A, {
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(now + 20 * DAY),
    stripeCustomerId: 'cus_test_1',
    stripeSubscriptionId: 'sub_test_1',
  })
  const res = await postWebhook({
    id: 'evt_bill_cancel_1',
    type: 'customer.subscription.deleted',
    data: {
      object: {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'canceled',
        current_period_end: Math.floor((now + 10 * DAY) / 1000),
      },
    },
  })
  assert.strictEqual(res.status, 200)
  const summary = await readJson(await getBilling())
  assert.strictEqual(summary.plan, 'pro')
  assert.strictEqual(summary.subscription.status, 'canceled')
  assert.ok(summary.subscription.notice.includes('ends on'), summary.subscription.notice)
  assert.ok(summary.subscription.notice.includes('Free plan after that'), summary.subscription.notice)
})
