/**
 * Billing plans + entitlement tests (AF-020).
 *
 * Pure functions only: plan selection, explicit Free/Pro limits,
 * server-side entitlement decisions with plain-words refusals, the
 * usage-vs-limits table, subscription notices, and the month key
 * (pinned month boundary).
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const { planForUser, getPlanLimits, PLANS } = require('@/lib/billing/plans')
const {
  checkEntitlement,
  limitFor,
  usageSummary,
  subscriptionNotice,
} = require('@/lib/billing/entitlements')
const { monthKey } = require('@/lib/billing/metering')

const DAY = 24 * 60 * 60 * 1000

test('billing: Free and Pro both define all four limits, Pro above Free', () => {
  for (const plan of ['free', 'pro']) {
    const limits = getPlanLimits(plan)
    assert.strictEqual(typeof limits.runsPerMonth, 'number')
    assert.strictEqual(typeof limits.agents, 'number')
    assert.strictEqual(typeof limits.teamSeats, 'number')
    assert.strictEqual(typeof limits.kbDocuments, 'number')
    assert.ok(limits.runsPerMonth > 0 && limits.agents > 0)
    assert.ok(limits.teamSeats > 0 && limits.kbDocuments > 0)
  }
  assert.ok(PLANS.pro.limits.runsPerMonth > PLANS.free.limits.runsPerMonth)
  assert.ok(PLANS.pro.limits.agents > PLANS.free.limits.agents)
  assert.ok(PLANS.pro.limits.teamSeats > PLANS.free.limits.teamSeats)
  assert.ok(PLANS.pro.limits.kbDocuments > PLANS.free.limits.kbDocuments)
  assert.strictEqual(PLANS.pro.priceCentsPerMonth, 1900)
  assert.strictEqual(PLANS.free.priceCentsPerMonth, 0)
})

test('billing: planForUser — live Pro is Pro, everyone else is Free', () => {
  const now = new Date()
  const livePro = {
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(now.getTime() + 5 * DAY),
  }
  assert.strictEqual(planForUser(livePro, now), 'pro')
  // Paid-up cancellation keeps Pro until the period end.
  assert.strictEqual(
    planForUser({ ...livePro, subscriptionStatus: 'canceled' }, now),
    'pro',
  )
  // Trial user: Free plan with time left (the trial gate, not a plan name).
  assert.strictEqual(
    planForUser({
      subscriptionPlan: 'free',
      subscriptionStatus: 'trialing',
      trialEndsAt: new Date(now.getTime() + 10 * DAY),
    }, now),
    'free',
  )
  // Expired Pro and expired trial are both Free.
  assert.strictEqual(
    planForUser({ ...livePro, subscriptionEndsAt: new Date(now.getTime() - DAY) }, now),
    'free',
  )
  assert.strictEqual(planForUser({}, now), 'free')
})

test('billing: run limit — one below allowed, at limit refused in plain words', () => {
  const freeRuns = limitFor('free', 'run')
  assert.strictEqual(checkEntitlement('free', 'run', freeRuns - 1).allowed, true)
  const denied = checkEntitlement('free', 'run', freeRuns)
  assert.strictEqual(denied.allowed, false)
  assert.ok(denied.reason.includes('Free'), denied.reason)
  assert.ok(denied.reason.includes(String(freeRuns)), denied.reason)
  assert.ok(denied.reason.includes('this month'), denied.reason)
  assert.ok(denied.reason.includes('Upgrade to Pro'), denied.reason)
  // Over the limit is denied too, and the reason names the real count.
  const over = checkEntitlement('free', 'run', freeRuns + 7)
  assert.strictEqual(over.allowed, false)
  assert.ok(over.reason.includes(String(freeRuns + 7)), over.reason)
})

test('billing: agent limit — Free cap enforced, reason names the cap', () => {
  assert.strictEqual(checkEntitlement('free', 'agent', 9).allowed, true)
  const denied = checkEntitlement('free', 'agent', 10)
  assert.strictEqual(denied.allowed, false)
  assert.ok(denied.reason.includes('10 agents'), denied.reason)
  assert.ok(denied.reason.includes('Free'), denied.reason)
  assert.strictEqual(checkEntitlement('pro', 'agent', 99).allowed, true)
  assert.strictEqual(checkEntitlement('pro', 'agent', 100).allowed, false)
})

test('billing: seat limit — owner alone fits Free, a second seat does not', () => {
  assert.strictEqual(checkEntitlement('free', 'seat', 0).allowed, true)
  const denied = checkEntitlement('free', 'seat', 1)
  assert.strictEqual(denied.allowed, false)
  assert.ok(denied.reason.includes('team seats'), denied.reason)
  assert.strictEqual(checkEntitlement('pro', 'seat', 9).allowed, true)
  assert.strictEqual(checkEntitlement('pro', 'seat', 10).allowed, false)
})

test('billing: KB document limit — Free cap enforced', () => {
  assert.strictEqual(checkEntitlement('free', 'kb_document', 24).allowed, true)
  const denied = checkEntitlement('free', 'kb_document', 25)
  assert.strictEqual(denied.allowed, false)
  assert.ok(denied.reason.includes('knowledge-base documents'), denied.reason)
  assert.strictEqual(checkEntitlement('pro', 'kb_document', 499).allowed, true)
  assert.strictEqual(checkEntitlement('pro', 'kb_document', 500).allowed, false)
})

test('billing: Pro refusal names Pro as the highest plan, not an upgrade', () => {
  const denied = checkEntitlement('pro', 'run', 5000)
  assert.strictEqual(denied.allowed, false)
  assert.ok(denied.reason.includes('Pro'), denied.reason)
  assert.ok(denied.reason.includes('highest plan'), denied.reason)
  assert.ok(!denied.reason.includes('Upgrade to Pro'), denied.reason)
})

test('billing: usageSummary reports used vs limit per kind', () => {
  const summary = usageSummary('free', {
    runsUsed: 42,
    agents: 3,
    teamSeats: 0,
    kbDocuments: 7,
  })
  assert.strictEqual(summary.plan, 'free')
  assert.deepStrictEqual(summary.runs, { used: 42, limit: 100 })
  assert.deepStrictEqual(summary.agents, { used: 3, limit: 10 })
  assert.deepStrictEqual(summary.teamSeats, { used: 0, limit: 1 })
  assert.deepStrictEqual(summary.kbDocuments, { used: 7, limit: 25 })
})

test('billing: monthKey pins the UTC month boundary', () => {
  assert.strictEqual(monthKey(new Date('2026-12-31T23:59:59Z')), '2026-12')
  assert.strictEqual(monthKey(new Date('2027-01-01T00:00:00Z')), '2027-01')
  assert.strictEqual(monthKey(new Date('2027-01-15T12:00:00Z')), '2027-01')
  assert.notStrictEqual(
    monthKey(new Date('2026-12-31T23:59:59Z')),
    monthKey(new Date('2027-01-01T00:00:00Z')),
  )
})

test('billing: subscriptionNotice — past due, canceling, ended, and quiet', () => {
  const pastDue = subscriptionNotice({ subscriptionStatus: 'past_due', subscriptionPlan: 'pro' })
  assert.ok(pastDue.includes('payment failed'), pastDue)
  assert.ok(pastDue.includes('Pro is paused'), pastDue)
  assert.ok(pastDue.includes('nothing has been deleted'), pastDue)

  const now = new Date()
  const endsAt = new Date(now.getTime() + 10 * DAY)
  const canceling = subscriptionNotice({
    subscriptionStatus: 'canceled',
    subscriptionPlan: 'pro',
    subscriptionEndsAt: endsAt,
  }, now)
  assert.ok(canceling.includes('ends on'), canceling)
  assert.ok(canceling.includes('Free plan after that'), canceling)

  const ended = subscriptionNotice({
    subscriptionStatus: 'canceled',
    subscriptionPlan: 'pro',
    subscriptionEndsAt: new Date(now.getTime() - DAY),
  }, now)
  assert.ok(ended.includes('has ended'), ended)
  assert.ok(ended.includes('Free plan'), ended)

  assert.strictEqual(
    subscriptionNotice({ subscriptionStatus: 'active', subscriptionPlan: 'pro' }, now),
    null,
  )
  assert.strictEqual(
    subscriptionNotice({ subscriptionStatus: 'trialing', subscriptionPlan: 'free' }, now),
    null,
  )
})
