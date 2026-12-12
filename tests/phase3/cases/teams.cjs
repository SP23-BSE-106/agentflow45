/**
 * AgentFlow Teams tests (AF-015) — teams, membership, team agents.
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) — no
 * live server, no live provider.
 *
 * Covered here:
 * - Auth: guests get 401 on every teams endpoint, never team data.
 * - Teams: create (validation), list-my-teams, detail, rename, delete.
 * - Membership: owner adds/removes, members cannot manage members,
 *   duplicate add 409, unknown user 404, owner cannot be removed,
 *   non-members get 403 (never data) on team/agents/runs reads.
 * - Team agents: share (creator only, one team at a time), list (no
 *   key material), edit/delete (owner or creator only), unshare.
 * - No-team regression (req 5): a user with no team sees exactly what
 *   they saw before — empty teams list, personal agents list without
 *   another user's team agent, guest lists empty.
 *
 * Runs + chat live in teams-runs.cjs.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const teams = require('@/app/api/teams/handler')
const agentsHandler = require('@/app/api/agents/handler')

const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID

function call(method, segments, body) {
  const path = segments.length === 0 ? '' : `/${segments.join('/')}`
  return teams[method](req(`http://test/api/teams${path}`, { method, body }), {
    params: Promise.resolve({ path: segments }),
  })
}

function asUserA() {
  jwtFake.__setToken('tok-user-a')
}

function asUserB() {
  jwtFake.__setToken('tok-user-b')
}

function asGuest() {
  jwtFake.__setToken(null)
}

async function seedUser(id, email, overrides = {}) {
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(id),
    email,
    passwordHash: 'test-hash',
    emailVerified: true,
    createdAt: new Date(),
    ...overrides,
  })
}

// AF-020 (merge-3): adding a member is seat-gated — the Free plan holds
// 1 seat (just the owner), so the owner in these tests is Pro. The
// Free-owner refusal itself is proven in billing-gates.cjs.
const DAY = 24 * 60 * 60 * 1000
const PRO_OWNER = {
  subscriptionPlan: 'pro',
  subscriptionStatus: 'active',
  subscriptionEndsAt: new Date(Date.now() + 20 * DAY),
}

async function seedAgent(name, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: extra.userId || USER_A,
    name,
    prompt: `You are ${name}.`,
    status: 'draft',
    workflow: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId.toHexString()
}

async function createTeam(name = 'Support Team', description) {
  asUserA()
  const res = await call('POST', [], { name, ...(description ? { description } : {}) })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, `create team: ${JSON.stringify(body)}`)
  return body
}

async function addMember(teamId, userId) {
  // The handler only adds users that exist; seed both test users here
  // so callers do not have to. The owner is Pro (see PRO_OWNER above).
  await seedUser(USER_A, 'a@example.com', PRO_OWNER).catch(() => undefined)
  await seedUser(USER_B, 'b@example.com').catch(() => undefined)
  asUserA()
  const res = await call('POST', [teamId, 'members'], { userId })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, `add member: ${JSON.stringify(body)}`)
  return body
}

// ── Auth ─────────────────────────────────────────────────────────────

test('teams: guests get 401 on every endpoint, never team data', async () => {
  asGuest()
  for (const [method, segments] of [
    ['GET', []],
    ['POST', []],
    ['GET', ['aaaaaaaaaaaaaaaaaaaaaaaa']],
    ['PATCH', ['aaaaaaaaaaaaaaaaaaaaaaaa']],
    ['DELETE', ['aaaaaaaaaaaaaaaaaaaaaaaa']],
    ['GET', ['aaaaaaaaaaaaaaaaaaaaaaaa', 'members']],
    ['GET', ['aaaaaaaaaaaaaaaaaaaaaaaa', 'agents']],
    ['GET', ['aaaaaaaaaaaaaaaaaaaaaaaa', 'runs']],
    ['POST', ['aaaaaaaaaaaaaaaaaaaaaaaa', 'runs']],
    ['POST', ['aaaaaaaaaaaaaaaaaaaaaaaa', 'chat']],
  ]) {
    const res = await call(method, segments, method === 'GET' ? undefined : {})
    assert.strictEqual(res.status, 401, `${method} ${segments.join('/')}`)
    assert.ok(!(await readJson(res)).team, 'no team data for guests')
  }
})

// ── Teams: create / list / detail / rename / delete ──────────────────

test('teams: create validates the name and lists only my teams', async () => {
  asUserA()
  const bad = await call('POST', [], { name: '   ' })
  assert.strictEqual(bad.status, 400)
  const long = await call('POST', [], { name: 'x'.repeat(121) })
  assert.strictEqual(long.status, 400)
  const symbols = await call('POST', [], { name: '!!!' })
  assert.strictEqual(symbols.status, 400)

  const team = await createTeam('Support Team', 'Handles support')
  assert.strictEqual(team.name, 'Support Team')
  assert.strictEqual(team.role, 'owner')
  assert.strictEqual(team.ownerId, USER_A)
  assert.ok(team._id)

  const list = await call('GET', [])
  assert.strictEqual(list.status, 200)
  const mine = await readJson(list)
  assert.strictEqual(mine.length, 1)
  assert.strictEqual(mine[0]._id, team._id)

  asUserB()
  const others = await call('GET', [])
  assert.strictEqual((await readJson(others)).length, 0)
})

test('teams: detail shows members; non-members get 403, unknown ids 404', async () => {
  const team = await createTeam()
  const detail = await call('GET', [team._id])
  assert.strictEqual(detail.status, 200)
  const body = await readJson(detail)
  assert.strictEqual(body.team.name, 'Support Team')
  assert.deepStrictEqual(
    body.members.map((m) => [m.userId, m.role]),
    [[USER_A, 'owner']],
  )

  asUserB()
  const forbidden = await call('GET', [team._id])
  assert.strictEqual(forbidden.status, 403)
  assert.ok(!(await readJson(forbidden)).team, 'no team data for non-members')

  const missing = await call('GET', [new ObjectId().toHexString()])
  assert.strictEqual(missing.status, 404)
  const malformed = await call('GET', ['not-an-id'])
  assert.strictEqual(malformed.status, 404)
})

test('teams: only the owner can rename or delete; delete unshares agents', async () => {
  const team = await createTeam()
  await addMember(team._id, USER_B)
  const agentId = await seedAgent('Shared Agent')
  asUserA()
  const shared = await call('POST', [team._id, 'agents'], { agentId })
  assert.strictEqual(shared.status, 200)

  asUserB()
  const rename = await call('PATCH', [team._id], { name: 'Renamed' })
  assert.strictEqual(rename.status, 403)
  const del = await call('DELETE', [team._id])
  assert.strictEqual(del.status, 403)

  asUserA()
  const renamed = await call('PATCH', [team._id], { name: 'Renamed Team' })
  assert.strictEqual(renamed.status, 200)
  assert.strictEqual((await readJson(renamed)).name, 'Renamed Team')
  const empty = await call('PATCH', [team._id], {})
  assert.strictEqual(empty.status, 400)

  const deleted = await call('DELETE', [team._id])
  assert.strictEqual(deleted.status, 200)
  assert.deepStrictEqual(await readJson(deleted), { deleted: true })
  assert.strictEqual((await call('GET', [team._id])).status, 404)
  // The agent survives as a personal agent of its creator, unshared.
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentId) })
  assert.ok(agent, 'agent still exists after its team is deleted')
  assert.ok(!agent.teamId, 'agent is unshared after its team is deleted')
  assert.strictEqual(
    await dbFake.__db.collection('team_memberships').countDocuments({ teamId: team._id }),
    0,
  )
})

// ── Members ──────────────────────────────────────────────────────────

test('teams: owner adds members; members cannot manage members', async () => {
  await seedUser(USER_A, 'a@example.com', PRO_OWNER)
  await seedUser(USER_B, 'b@example.com')
  const team = await createTeam()
  await addMember(team._id, USER_B)

  asUserB()
  const members = await call('GET', [team._id, 'members'])
  assert.strictEqual(members.status, 200)
  assert.deepStrictEqual(
    (await readJson(members)).map((m) => [m.userId, m.role]),
    [
      [USER_A, 'owner'],
      [USER_B, 'member'],
    ],
  )
  const sneaky = await call('POST', [team._id, 'members'], { userId: USER_A })
  assert.strictEqual(sneaky.status, 403)

  asUserA()
  const dup = await call('POST', [team._id, 'members'], { userId: USER_B })
  assert.strictEqual(dup.status, 409)
  const ghost = await call('POST', [team._id, 'members'], { userId: new ObjectId().toHexString() })
  assert.strictEqual(ghost.status, 404)
  const ownerRole = await call('POST', [team._id, 'members'], { userId: USER_B, role: 'owner' })
  assert.strictEqual(ownerRole.status, 400)
})

test('teams: owner removes members; the owner cannot be removed', async () => {
  await seedUser(USER_A, 'a@example.com', PRO_OWNER)
  await seedUser(USER_B, 'b@example.com')
  const team = await createTeam()
  await addMember(team._id, USER_B)

  asUserB()
  const selfRemove = await call('DELETE', [team._id, 'members'], { userId: USER_B })
  assert.strictEqual(selfRemove.status, 403)

  asUserA()
  const removeOwner = await call('DELETE', [team._id, 'members'], { userId: USER_A })
  assert.strictEqual(removeOwner.status, 400)
  const removed = await call('DELETE', [team._id, 'members'], { userId: USER_B })
  assert.strictEqual(removed.status, 200)
  const gone = await call('DELETE', [team._id, 'members'], { userId: USER_B })
  assert.strictEqual(gone.status, 404)

  asUserB()
  assert.strictEqual((await call('GET', [team._id])).status, 403)
})

// ── Team agents ──────────────────────────────────────────────────────

test('teams: share lists team agents without key material; non-members get 403', async () => {
  const team = await createTeam()
  await addMember(team._id, USER_B)
  const agentId = await seedAgent('Billing Agent', { userApiKey: 'test-encrypted-key', webhookSecret: 'test-secret' })

  asUserB()
  const before = await call('GET', [team._id, 'agents'])
  assert.deepStrictEqual(await readJson(before), [])

  // A member cannot share someone else's agent — 404, no leak.
  const foreign = await call('POST', [team._id, 'agents'], { agentId })
  assert.strictEqual(foreign.status, 404)

  asUserA()
  const shared = await call('POST', [team._id, 'agents'], { agentId })
  assert.strictEqual(shared.status, 200)
  assert.strictEqual((await readJson(shared)).teamId, team._id)
  const again = await call('POST', [team._id, 'agents'], { agentId })
  assert.strictEqual(again.status, 409)

  asUserB()
  const listed = await call('GET', [team._id, 'agents'])
  assert.strictEqual(listed.status, 200)
  const agents = await readJson(listed)
  assert.strictEqual(agents.length, 1)
  assert.strictEqual(agents[0].name, 'Billing Agent')
  assert.ok(!('userApiKey' in agents[0]) && !('webhookSecret' in agents[0]))
  assert.ok(!JSON.stringify(agents).includes('test-encrypted-key'))

  const one = await call('GET', [team._id, 'agents', agentId])
  assert.strictEqual(one.status, 200)
  assert.strictEqual((await readJson(one)).name, 'Billing Agent')
})

test('teams: an agent belongs to at most one team', async () => {
  const teamA = await createTeam('Team A')
  const teamB = await createTeam('Team B')
  const agentId = await seedAgent('Shared Agent')
  asUserA()
  assert.strictEqual((await call('POST', [teamA._id, 'agents'], { agentId })).status, 200)
  const second = await call('POST', [teamB._id, 'agents'], { agentId })
  assert.strictEqual(second.status, 409)
})

test('teams: only the owner or the creator can edit or delete a team agent', async () => {
  const team = await createTeam()
  await addMember(team._id, USER_B)
  const agentId = await seedAgent('Billing Agent')

  asUserB()
  const memberEdit = await call('PATCH', [team._id, 'agents', agentId], { name: 'Nope' })
  assert.strictEqual(memberEdit.status, 404, 'not yet shared: the agent is invisible to a member')
  const memberDelete = await call('DELETE', [team._id, 'agents', agentId])
  assert.strictEqual(memberDelete.status, 404)

  asUserA()
  assert.strictEqual((await call('POST', [team._id, 'agents'], { agentId })).status, 200)

  asUserB()
  assert.strictEqual((await call('PATCH', [team._id, 'agents', agentId], { name: 'Nope' })).status, 403)
  assert.strictEqual((await call('DELETE', [team._id, 'agents', agentId])).status, 403)
  assert.strictEqual((await call('POST', [team._id, 'agents', agentId], { action: 'unshare' })).status, 403)

  // The owner path, where owner != creator: B shares their own agent;
  // A, as team owner (not the agent's creator), edits and deletes it.
  const bAgentId = await seedAgent('Member Agent', { userId: USER_B })
  asUserB()
  assert.strictEqual((await call('POST', [team._id, 'agents'], { agentId: bAgentId })).status, 200)
  asUserA()
  const ownerEdit = await call('PATCH', [team._id, 'agents', bAgentId], { description: 'Edited by the owner.' })
  assert.strictEqual(ownerEdit.status, 200)
  assert.strictEqual((await readJson(ownerEdit)).description, 'Edited by the owner.')
  const ownerDelete = await call('DELETE', [team._id, 'agents', bAgentId])
  assert.strictEqual(ownerDelete.status, 200)
  assert.strictEqual(await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(bAgentId) }), null)
})

test('teams: edit validates name uniqueness and status; unshare keeps the agent personal', async () => {
  const team = await createTeam()
  const firstId = await seedAgent('First Agent')
  const secondId = await seedAgent('Second Agent')
  asUserA()
  assert.strictEqual((await call('POST', [team._id, 'agents'], { agentId: firstId })).status, 200)
  assert.strictEqual((await call('POST', [team._id, 'agents'], { agentId: secondId })).status, 200)

  const clash = await call('PATCH', [team._id, 'agents', secondId], { name: 'First Agent' })
  assert.strictEqual(clash.status, 409)
  const badStatus = await call('PATCH', [team._id, 'agents', secondId], { status: 'exploding' })
  assert.strictEqual(badStatus.status, 400)
  const ok = await call('PATCH', [team._id, 'agents', secondId], { name: 'Renamed Agent', status: 'paused' })
  assert.strictEqual(ok.status, 200)
  assert.strictEqual((await readJson(ok)).name, 'Renamed Agent')

  const unshared = await call('POST', [team._id, 'agents', secondId], { action: 'unshare' })
  assert.strictEqual(unshared.status, 200)
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(secondId) })
  assert.ok(agent, 'unsharing keeps the agent')
  assert.ok(!agent.teamId, 'unsharing clears the team link')
  const listed = await call('GET', [team._id, 'agents'])
  assert.strictEqual((await readJson(listed)).length, 1)

  const badAction = await call('POST', [team._id, 'agents', firstId], { action: 'explode' })
  assert.strictEqual(badAction.status, 400)
})

// ── No-team regression (req 5) ───────────────────────────────────────

test('teams: a user with no team sees exactly what they saw before', async () => {
  const team = await createTeam()
  const agentId = await seedAgent('Billing Agent')
  asUserA()
  assert.strictEqual((await call('POST', [team._id, 'agents'], { agentId })).status, 200)

  // B has no team, no agents: empty teams list, empty personal list.
  asUserB()
  assert.deepStrictEqual(await readJson(await call('GET', [])), [])
  const personal = await agentsHandler.GET(req('http://test/api/agents', { method: 'GET' }))
  assert.strictEqual(personal.status, 200)
  assert.deepStrictEqual(await readJson(personal), [])

  // A still sees their own team agent in their personal list — it is
  // their agent, shared; sharing never hid it from its creator.
  asUserA()
  const mine = await agentsHandler.GET(req('http://test/api/agents', { method: 'GET' }))
  const mineBody = await readJson(mine)
  assert.strictEqual(mineBody.length, 1)
  assert.strictEqual(mineBody[0].name, 'Billing Agent')

  // Guests see nothing anywhere.
  asGuest()
  const guestTeams = await call('GET', [])
  assert.strictEqual(guestTeams.status, 401)
  const guestAgents = await agentsHandler.GET(req('http://test/api/agents', { method: 'GET' }))
  assert.deepStrictEqual(await readJson(guestAgents), [])
})
