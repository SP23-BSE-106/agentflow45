/**
 * Billing entitlement gates (merge-3) — the three wirings AF-020 left
 * to the merge lane, proven end to end through the real handlers:
 * - run start (/api/execute): Free at 100 runs/month gets 403 + the
 *   plain-words reason; under the limit the run starts and is metered;
 *   a run that never starts (unknown agent) is never metered.
 * - team seat add (/api/teams/:id/members): a Free owner (1 seat, just
 *   the owner) gets 403; a Pro owner adds and the seat is metered.
 * - KB document add (/api/rag/upload): Free at 25 documents gets 403;
 *   under the limit the gate passes (the upload then fails on its own
 *   file validation, proving the gate — not the upload — let it through).
 *
 * The agent-create gate is deliberately NOT wired (open product
 * decision — Zohaib has not confirmed the Free 10-agent cap vs the
 * "unlimited AI agents" copy) and has no test here.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const executeRoute = require('@/app/api/execute/handler')
const teams = require('@/app/api/teams/handler')
const upload = require('@/app/api/rag/upload/handler')
const { recordUsage } = require('@/lib/billing/metering')

const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID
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
    email: userId === USER_A ? 'a@example.com' : 'b@example.com',
    passwordHash: 'test-hash',
    emailVerified: true,
    createdAt: new Date(),
    ...overrides,
  })
}

async function seedAgent() {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER_A,
    name: 'Gate Agent',
    prompt: 'You are Gate Agent.',
    status: 'draft',
    workflow: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

function callExecute(body, ip) {
  return executeRoute.POST(
    req('http://localhost:3000/api/execute', {
      headers: { 'x-forwarded-for': ip },
      body,
    }),
  )
}

function callTeams(method, segments, body) {
  const path = segments.length === 0 ? '' : `/${segments.join('/')}`
  return teams[method](req(`http://test/api/teams${path}`, { method, body }), {
    params: Promise.resolve({ path: segments }),
  })
}

async function createTeamAsA() {
  asUserA()
  const res = await callTeams('POST', [], { name: 'Gate Team' })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, `create team: ${JSON.stringify(body)}`)
  return body
}

// ── Run gate ─────────────────────────────────────────────────────────

test('billing gates: Free user at 100 runs/month cannot start a run', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  for (let i = 0; i < 100; i++) {
    await recordUsage(dbFake.__db, { userId: USER_A, kind: 'run' })
  }
  const res = await callExecute(
    { agentId: new ObjectId().toHexString(), input: 'Hello.' },
    '203.0.113.91',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.ok(
    body.error.includes('100 of 100 runs'),
    `refusal must name the limit: ${JSON.stringify(body)}`,
  )
  assert.strictEqual(
    await dbFake.__db.collection('usage_records').countDocuments({ userId: USER_A, kind: 'run' }),
    100,
    'a refused run must not be metered',
  )
})

test('billing gates: Free user under the run limit starts a queued run and it is metered', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  const agentId = await seedAgent()
  const res = await callExecute({ agentId, input: 'Hello.', async: true }, '203.0.113.92')
  const body = await readJson(res)
  assert.strictEqual(res.status, 202, JSON.stringify(body))
  assert.strictEqual(body.queued, true)
  assert.strictEqual(
    await dbFake.__db.collection('usage_records').countDocuments({ userId: USER_A, kind: 'run' }),
    1,
    'a started run must be metered exactly once',
  )
})

test('billing gates: a run that never starts (unknown agent) is not metered', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  const res = await callExecute(
    { agentId: new ObjectId().toHexString(), input: 'Hello.' },
    '203.0.113.93',
  )
  const body404 = await readJson(res)
  assert.strictEqual(res.status, 404, JSON.stringify(body404))
  assert.strictEqual(
    await dbFake.__db.collection('usage_records').countDocuments({ userId: USER_A, kind: 'run' }),
    0,
    'a run that never started must not be metered',
  )
})

// ── Seat gate ────────────────────────────────────────────────────────

test('billing gates: Free owner at the 1-seat limit cannot add a team member', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  await seedUser(USER_B)
  const team = await createTeamAsA()
  const res = await callTeams('POST', [team._id, 'members'], { userId: USER_B })
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.ok(
    body.error.includes('1 of 1 team seats'),
    `refusal must name the limit: ${JSON.stringify(body)}`,
  )
  assert.strictEqual(
    await dbFake.__db.collection('team_memberships').countDocuments({ teamId: team._id }),
    1,
    'only the owner row may exist after a refused add',
  )
  assert.strictEqual(
    await dbFake.__db.collection('usage_records').countDocuments({ userId: USER_A, kind: 'seat_add' }),
    0,
    'a refused seat must not be metered',
  )
})

test('billing gates: Pro owner adds a member and the seat is metered', async () => {
  asUserA()
  await seedUser(USER_A, PRO)
  await seedUser(USER_B)
  const team = await createTeamAsA()
  const res = await callTeams('POST', [team._id, 'members'], { userId: USER_B })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(
    await dbFake.__db.collection('usage_records').countDocuments({ userId: USER_A, kind: 'seat_add' }),
    1,
    'an added seat must be metered exactly once',
  )
})

// ── KB-document gate ─────────────────────────────────────────────────

test('billing gates: Free user at 25 KB documents cannot upload', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  // The phase-3 fake DB has no insertMany — insert one by one.
  for (let i = 0; i < 25; i++) {
    await dbFake.__db.collection('rag_documents').insertOne({
      _id: new ObjectId(),
      userId: USER_A,
      name: `doc-${i}.txt`,
      createdAt: new Date(),
    })
  }
  const res = await upload.POST(new Request('http://localhost:3000/api/rag/upload', { method: 'POST' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.ok(
    body.error.includes('25 of 25 knowledge-base documents'),
    `refusal must name the limit: ${JSON.stringify(body)}`,
  )
  assert.strictEqual(
    await dbFake.__db.collection('usage_records').countDocuments({ userId: USER_A, kind: 'kb_document' }),
    0,
    'a refused upload must not be metered',
  )
})

test('billing gates: Free user under the KB limit passes the gate', async () => {
  asUserA()
  await seedUser(USER_A, FREE)
  // No file in the body: the upload fails on its own file validation
  // (400) — proving the gate let it through instead of refusing it.
  const res = await upload.POST(new Request('http://localhost:3000/api/rag/upload', { method: 'POST' }))
  const body400 = await readJson(res)
  assert.strictEqual(res.status, 400, JSON.stringify(body400))
})
