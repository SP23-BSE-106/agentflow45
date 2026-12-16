/**
 * Agent-create entitlement gate (Apple fix M10) — the wiring the
 * audit's merged report left open ("the agent-create count gate is
 * still unwired awaiting the owner's Free-cap decision") and the
 * fix contract closed: the Free plan caps agents at 10, the billing
 * copy says "Create up to 10 AI agents", and POST /api/agents now
 * enforces the same number with checkEntitlement.
 *
 * Proven end to end through the real handler:
 * - Free user at 10 agents: the 11th create gets 403 + the
 *   plain-words reason naming "10 of 10 agents", and the refused
 *   creation is never stored (count stays 10).
 * - Free user at 9 agents: the 10th create succeeds (201) and the
 *   count becomes 10.
 * - Pro user at 10 agents: creation succeeds — the Pro cap is 100,
 *   so the Free limit must not leak into the Pro path.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const agents = require('@/app/api/agents/handler')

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

function createAgent(name, ip) {
  return agents.POST(
    req('http://localhost:3000/api/agents', {
      headers: { 'x-forwarded-for': ip },
      body: { name },
    }),
  )
}

test('billing agent gate: Free user at 10 agents cannot create an 11th', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  await seedAgents(10)
  const res = await createAgent('Eleventh Agent', '203.0.113.101')
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.ok(
    body.error.includes('10 of 10 agents'),
    `refusal must name the limit: ${JSON.stringify(body)}`,
  )
  assert.ok(
    body.error.includes('Upgrade to Pro'),
    `refusal must say how to raise the limit: ${JSON.stringify(body)}`,
  )
  assert.strictEqual(await countAgentsOwned(), 10, 'a refused creation must not be stored')
})

test('billing agent gate: Free user at 9 agents creates the 10th', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  await seedAgents(9)
  const res = await createAgent('Tenth Agent', '203.0.113.102')
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(await countAgentsOwned(), 10, 'an allowed creation must be stored')
})

test('billing agent gate: Pro user at 10 agents creates freely', async () => {
  asUserA()
  await seedUser(USER_A, PRO)
  await seedAgents(10)
  const res = await createAgent('Eleventh Agent', '203.0.113.103')
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(await countAgentsOwned(), 11, 'an allowed creation must be stored')
})
