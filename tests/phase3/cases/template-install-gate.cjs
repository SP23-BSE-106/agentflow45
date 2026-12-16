/**
 * Template-install entitlement gate (merge-6, Apple fix M10 follow-up).
 *
 * F3 wired the agent-count gate into POST /api/agents but found the
 * install path bypassed it: src/lib/templates/store.ts inserted the
 * agent row directly, so a Free user at 10 agents could still install
 * an 11th agent via a template. installTemplate now runs the same
 * checkEntitlement(plan, 'agent', countAgents) before any insert.
 *
 * Proven end to end through the real templates handler:
 * - Free user at 10 agents: install gets 403 + the plain-words reason
 *   naming "10 of 10 agents", the agent count stays 10, and the
 *   template install count stays 0 (a refused install never counts).
 * - Free user at 9 agents: install succeeds (201) and the count
 *   becomes 10.
 * - Pro user at 10 agents: install succeeds — the Pro cap is 100, so
 *   the Free limit must not leak into the Pro path.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const templates = require('@/app/api/templates/handler')

const USER_A = jwtFake.USER_A_ID
const DAY = 24 * 60 * 60 * 1000

const FREE = {
  subscriptionPlan: 'free',
  subscriptionStatus: 'trialing',
  trialEndsAt: new Date(Date.now() + 30 * DAY),
}
const PRO = {
  subscriptionPlan: 'pro',
  subscriptionStatus: 'active',
  subscriptionEndsAt: new Date(Date.now() + 20 * DAY),
}

function asUserA() {
  jwtFake.__setToken('tok-user-a')
}

async function seedUser(userId, overrides = {}) {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(userId),
    email: 'a@example.com',
    passwordHash: 'test-hash',
    emailVerified: true,
    createdAt: new Date(),
    ...overrides,
  })
}

async function seedAgents(count) {
  for (let i = 0; i < count; i++) {
    await dbFake.__db.collection('agents').insertOne({
      _id: new ObjectId(),
      userId: USER_A,
      name: `Seed Agent ${i}`,
      nameNormalized: `seed agent ${i}`,
      prompt: 'Seeded for the gate test.',
      status: 'draft',
      workflow: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  }
}

function countAgentsOwned() {
  return dbFake.__db.collection('agents').countDocuments({ userId: USER_A })
}

async function installCount(templateId) {
  const res = await templates.GET(req('http://localhost:3000/api/templates', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  return body.templates.find((t) => t.id === templateId).installs
}

async function install(templateId) {
  const res = await templates.POST(
    req(`http://localhost:3000/api/templates/${templateId}/install`, { body: {} }),
  )
  return { res, body: await readJson(res) }
}

test('template install gate: Free user at 10 agents cannot install an 11th', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  await seedAgents(10)
  const { res, body } = await install('text-shaper')
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.ok(
    body.error.includes('10 of 10 agents'),
    `refusal must name the limit: ${JSON.stringify(body)}`,
  )
  assert.ok(
    body.error.includes('Upgrade to Pro'),
    `refusal must say how to raise the limit: ${JSON.stringify(body)}`,
  )
  assert.strictEqual(await countAgentsOwned(), 10, 'a refused install must not store an agent')
  assert.strictEqual(await installCount('text-shaper'), 0, 'a refused install must not count')
})

test('template install gate: Free user at 9 agents installs the 10th', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  await seedAgents(9)
  const { res, body } = await install('text-shaper')
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(await countAgentsOwned(), 10, 'an allowed install must be stored')
  assert.strictEqual(await installCount('text-shaper'), 1, 'an allowed install must count once')
})

test('template install gate: Pro user at 10 agents installs freely', async () => {
  asUserA()
  await seedUser(USER_A, PRO)
  await seedAgents(10)
  const { res, body } = await install('text-shaper')
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(await countAgentsOwned(), 11, 'an allowed install must be stored')
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}
