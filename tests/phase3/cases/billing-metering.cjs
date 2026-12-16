/**
 * Billing metering tests (AF-020).
 *
 * recordUsage / getMonthlyUsage against the fake DB: kinds are counted
 * separately, team rows belong to the team, months are isolated by the
 * pinned month key, and the live stock counters read the real
 * collections (agents, rag_documents, teams).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const {
  recordUsage,
  getMonthlyUsage,
  countAgents,
  countKbDocuments,
  countTeamSeats,
  monthKey,
} = require('@/lib/billing/metering')

const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID

function db() {
  return dbFake.__db
}

test('billing: recordUsage counts each kind separately for the month', async () => {
  await recordUsage(db(), { userId: USER_A, kind: 'run' })
  await recordUsage(db(), { userId: USER_A, kind: 'run' })
  await recordUsage(db(), { userId: USER_A, kind: 'agent_create' })
  await recordUsage(db(), { userId: USER_A, kind: 'seat_add' })
  const usage = await getMonthlyUsage(db(), { userId: USER_A })
  assert.strictEqual(usage.runs, 2)
  assert.strictEqual(usage.agentCreates, 1)
  assert.strictEqual(usage.seatAdds, 1)
  assert.strictEqual(usage.kbDocuments, 0)
  assert.strictEqual(usage.month, monthKey())
})

test('billing: usage is per user — B never inflates A', async () => {
  await recordUsage(db(), { userId: USER_A, kind: 'run' })
  await recordUsage(db(), { userId: USER_B, kind: 'run' })
  await recordUsage(db(), { userId: USER_B, kind: 'run' })
  await recordUsage(db(), { userId: USER_B, kind: 'run' })
  await recordUsage(db(), { userId: USER_B, kind: 'run' })
  await recordUsage(db(), { userId: USER_B, kind: 'run' })
  const a = await getMonthlyUsage(db(), { userId: USER_A })
  const b = await getMonthlyUsage(db(), { userId: USER_B })
  assert.strictEqual(a.runs, 1)
  assert.strictEqual(b.runs, 5)
})

test('billing: team rows belong to the team, not to personal usage', async () => {
  const teamId = new ObjectId().toString()
  await recordUsage(db(), { userId: USER_A, kind: 'run' })
  await recordUsage(db(), { userId: USER_A, teamId, kind: 'run' })
  await recordUsage(db(), { userId: USER_A, teamId, kind: 'run' })
  const personal = await getMonthlyUsage(db(), { userId: USER_A })
  const team = await getMonthlyUsage(db(), { userId: USER_A, teamId })
  const otherTeam = await getMonthlyUsage(db(), {
    userId: USER_A,
    teamId: new ObjectId().toString(),
  })
  assert.strictEqual(personal.runs, 1)
  assert.strictEqual(team.runs, 2)
  assert.strictEqual(otherTeam.runs, 0)
})

// Port amendment A8 (2026-12-01): the pinned rows were 2026-12-31 /
// 2027-01-01, but the test runs in December 2026, so the December row
// falls in the current month and the "current holds neither" assertion
// below fails — a date-dependent pin, not a metering bug (isolation
// itself is proven by the december/january counts). Shifted back one
// year: December 2025 / January 2026 are never the current month again.
test('billing: months are isolated by the pinned month key', async () => {
  await recordUsage(db(), {
    userId: USER_A,
    kind: 'run',
    at: new Date('2025-12-31T23:00:00Z'),
  })
  await recordUsage(db(), {
    userId: USER_A,
    kind: 'run',
    at: new Date('2026-01-01T00:30:00Z'),
  })
  const december = await getMonthlyUsage(db(), { userId: USER_A, month: '2025-12' })
  const january = await getMonthlyUsage(db(), { userId: USER_A, month: '2026-01' })
  assert.strictEqual(december.runs, 1)
  assert.strictEqual(january.runs, 1)
  // The current month holds neither pinned row.
  const current = await getMonthlyUsage(db(), { userId: USER_A })
  assert.strictEqual(current.runs, 0)
})

test('billing: recordUsage refuses a missing user and a bad amount', async () => {
  await assert.rejects(recordUsage(db(), { userId: '', kind: 'run' }), /userId/)
  await assert.rejects(recordUsage(db(), { userId: USER_A, kind: 'run', amount: 0 }), /positive/)
  await assert.rejects(recordUsage(db(), { userId: USER_A, kind: 'run', amount: -2 }), /positive/)
})

test('billing: countAgents reads the agents collection, owner-scoped', async () => {
  await db().collection('agents').insertOne({ _id: new ObjectId(), userId: USER_A, name: 'a1' })
  await db().collection('agents').insertOne({ _id: new ObjectId(), userId: USER_A, name: 'a2' })
  await db().collection('agents').insertOne({ _id: new ObjectId(), userId: USER_A, name: 'a3' })
  await db().collection('agents').insertOne({ _id: new ObjectId(), userId: USER_B, name: 'b1' })
  assert.strictEqual(await countAgents(db(), USER_A), 3)
  assert.strictEqual(await countAgents(db(), USER_B), 1)
})

test('billing: countKbDocuments reads rag_documents, owner-scoped', async () => {
  await db().collection('rag_documents').insertOne({ _id: new ObjectId(), userId: USER_A })
  await db().collection('rag_documents').insertOne({ _id: new ObjectId(), userId: USER_A })
  await db().collection('rag_documents').insertOne({ _id: new ObjectId(), userId: USER_B })
  assert.strictEqual(await countKbDocuments(db(), USER_A), 2)
  assert.strictEqual(await countKbDocuments(db(), USER_B), 1)
})

test('billing: countTeamSeats — no rows is 0, membership rows are the count', async () => {
  const teamId = new ObjectId()
  assert.strictEqual(await countTeamSeats(db(), teamId.toString()), 0)
  assert.strictEqual(await countTeamSeats(db(), 'not-an-objectid'), 0)
  await db().collection('teams').insertOne({
    _id: teamId,
    name: 'Test team',
    ownerId: USER_A,
    createdAt: new Date(),
  })
  // Owner alone: one membership row, one seat.
  await db().collection('team_memberships').insertOne({
    teamId: teamId.toString(),
    userId: USER_A,
    role: 'owner',
    addedAt: new Date(),
  })
  assert.strictEqual(await countTeamSeats(db(), teamId.toString()), 1)
  await db().collection('team_memberships').insertOne({
    teamId: teamId.toString(),
    userId: USER_B,
    role: 'member',
    addedAt: new Date(),
  })
  await db().collection('team_memberships').insertOne({
    teamId: teamId.toString(),
    userId: 'cccccccccccccccccccccccc',
    role: 'member',
    addedAt: new Date(),
  })
  assert.strictEqual(await countTeamSeats(db(), teamId.toString()), 3)
})
