/**
 * Scoped agent memory tests (AF-016).
 *
 * Through the phase-3 require hook (fake DB, fake JWT) — no live server.
 * Memory is scoped per agent, and per team when teamId is set; entries
 * carry a retention policy and explicit deletion, with ownership
 * enforced on every operation.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const memory = require('@/app/api/memory/handler')

const USER = jwtFake.USER_A_ID

function authA() {
  jwtFake.__setToken('tok-user-a')
}

function authB() {
  jwtFake.__setToken('tok-user-b')
}

async function seedAgent(userId = USER, name = 'Test Agent') {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId,
    name,
    prompt: 'Help.',
    status: 'draft',
    createdAt: new Date(),
  })
  return agentId.toHexString()
}

async function addEntry(agentId, text, extra = {}) {
  const res = await memory.POST(
    req('http://localhost:3000/api/memory', { body: { agentId, text, ...extra } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  return body.entry
}

test('memory: add + list returns the entry with a 30-day expiry', async () => {
  const agentId = await seedAgent()
  authA()
  const before = Date.now()
  const entry = await addEntry(agentId, 'The user prefers email summaries.')
  assert.strictEqual(entry.agentId, agentId)
  assert.strictEqual(entry.scope, 'agent')
  assert.strictEqual(entry.kind, 'note')
  assert.strictEqual(entry.retentionDays, 30)
  const created = new Date(entry.createdAt).getTime()
  const expires = new Date(entry.expiresAt).getTime()
  assert.ok(Math.abs(expires - created - 30 * 24 * 60 * 60 * 1000) < 5000, `expiry off: ${entry.expiresAt}`)
  assert.ok(created >= before - 5000)
  const list = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}`, { method: 'GET' }),
  )
  const listBody = await readJson(list)
  assert.strictEqual(listBody.entries.length, 1)
  assert.strictEqual(listBody.entries[0].id, entry.id)
})

test('memory: guests cannot use it', async () => {
  const agentId = await seedAgent()
  const res = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}`, { method: 'GET' }),
  )
  assert.strictEqual(res.status, 401, JSON.stringify(await readJson(res)))
})

test('memory: add for a missing agent is 404; for another user’s agent is 404', async () => {
  authA()
  const missing = await memory.POST(
    req('http://localhost:3000/api/memory', {
      body: { agentId: new ObjectId().toHexString(), text: 'hello' },
    }),
  )
  assert.strictEqual(missing.status, 404, JSON.stringify(await readJson(missing)))
  const foreignAgent = await seedAgent(jwtFake.USER_B_ID, 'Someone Else')
  const foreign = await memory.POST(
    req('http://localhost:3000/api/memory', { body: { agentId: foreignAgent, text: 'hello' } }),
  )
  assert.strictEqual(foreign.status, 404, JSON.stringify(await readJson(foreign)))
})

test('memory: add validates text and retentionDays', async () => {
  const agentId = await seedAgent()
  authA()
  const noText = await memory.POST(
    req('http://localhost:3000/api/memory', { body: { agentId, text: '   ' } }),
  )
  assert.strictEqual(noText.status, 400)
  const noAgent = await memory.POST(
    req('http://localhost:3000/api/memory', { body: { text: 'hello' } }),
  )
  assert.strictEqual(noAgent.status, 400)
  const badRetention = await memory.POST(
    req('http://localhost:3000/api/memory', { body: { agentId, text: 'hello', retentionDays: 0 } }),
  )
  assert.strictEqual(badRetention.status, 400)
  const tooLong = await memory.POST(
    req('http://localhost:3000/api/memory', { body: { agentId, text: 'hello', retentionDays: 400 } }),
  )
  assert.strictEqual(tooLong.status, 400)
  const badKind = await memory.POST(
    req('http://localhost:3000/api/memory', { body: { agentId, text: 'hello', kind: 'secret' } }),
  )
  // An unknown kind falls back to 'note' instead of failing the write.
  const badKindBody = await readJson(badKind)
  assert.strictEqual(badKind.status, 201, JSON.stringify(badKindBody))
  assert.strictEqual(badKindBody.entry.kind, 'note')
})

test('memory: list is scoped to the agent', async () => {
  const agentA = await seedAgent(USER, 'Agent A')
  const agentB = await seedAgent(USER, 'Agent B')
  authA()
  await addEntry(agentA, 'Fact for A.')
  await addEntry(agentB, 'Fact for B.')
  const listA = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentA}`, { method: 'GET' }),
  )
  const entriesA = (await readJson(listA)).entries
  assert.strictEqual(entriesA.length, 1)
  assert.strictEqual(entriesA[0].text, 'Fact for A.')
  const listB = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentB}`, { method: 'GET' }),
  )
  assert.strictEqual((await readJson(listB)).entries[0].text, 'Fact for B.')
})

test('memory: team entries only appear with the matching teamId', async () => {
  const agentId = await seedAgent()
  authA()
  await addEntry(agentId, 'Agent-only fact.')
  await addEntry(agentId, 'Team fact.', { teamId: 'team-1', kind: 'fact' })
  const agentOnly = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}`, { method: 'GET' }),
  )
  const agentEntries = (await readJson(agentOnly)).entries
  assert.strictEqual(agentEntries.length, 1)
  assert.strictEqual(agentEntries[0].text, 'Agent-only fact.')
  const team1 = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}&teamId=team-1`, { method: 'GET' }),
  )
  const teamEntries = (await readJson(team1)).entries
  assert.strictEqual(teamEntries.length, 1)
  assert.strictEqual(teamEntries[0].text, 'Team fact.')
  assert.strictEqual(teamEntries[0].scope, 'team')
  const team2 = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}&teamId=team-2`, { method: 'GET' }),
  )
  assert.deepStrictEqual((await readJson(team2)).entries, [])
})

test('memory: expired entries are never returned', async () => {
  const agentId = await seedAgent()
  authA()
  const fresh = await addEntry(agentId, 'Still good.')
  const expiredId = new ObjectId()
  await dbFake.__db.collection('agent_memory').insertOne({
    _id: expiredId,
    userId: USER,
    agentId,
    scope: 'agent',
    kind: 'fact',
    text: 'Long gone.',
    retentionDays: 1,
    expiresAt: new Date(Date.now() - 1000),
    createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(Date.now() - 1000),
  })
  const list = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}`, { method: 'GET' }),
  )
  const entries = (await readJson(list)).entries
  assert.strictEqual(entries.length, 1)
  assert.strictEqual(entries[0].id, fresh.id)
  const single = await memory.GET(
    req(`http://localhost:3000/api/memory/${expiredId.toHexString()}`, { method: 'GET' }),
  )
  assert.strictEqual(single.status, 404)
})

test('memory: delete one entry; another user’s entry is 404', async () => {
  const agentId = await seedAgent()
  authA()
  const entry = await addEntry(agentId, 'Delete me.')
  const del = await memory.DELETE(
    req(`http://localhost:3000/api/memory/${entry.id}`, { method: 'DELETE' }),
  )
  assert.strictEqual(del.status, 200, JSON.stringify(await readJson(del)))
  const list = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}`, { method: 'GET' }),
  )
  assert.deepStrictEqual((await readJson(list)).entries, [])
  const entry2 = await addEntry(agentId, 'Not yours.')
  authB()
  const foreign = await memory.DELETE(
    req(`http://localhost:3000/api/memory/${entry2.id}`, { method: 'DELETE' }),
  )
  assert.strictEqual(foreign.status, 404)
  authA()
  const stillThere = await memory.GET(
    req(`http://localhost:3000/api/memory/${entry2.id}`, { method: 'GET' }),
  )
  assert.strictEqual(stillThere.status, 200, JSON.stringify(await readJson(stillThere)))
})

test('memory: delete all for an agent leaves other agents alone', async () => {
  const agentA = await seedAgent(USER, 'Agent A')
  const agentB = await seedAgent(USER, 'Agent B')
  authA()
  await addEntry(agentA, 'A one.')
  await addEntry(agentA, 'A two.')
  await addEntry(agentB, 'B one.')
  const del = await memory.DELETE(
    req(`http://localhost:3000/api/memory?agentId=${agentA}`, { method: 'DELETE' }),
  )
  const delBody = await readJson(del)
  assert.strictEqual(del.status, 200, JSON.stringify(delBody))
  assert.strictEqual(delBody.deleted, 2)
  const listA = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentA}`, { method: 'GET' }),
  )
  assert.deepStrictEqual((await readJson(listA)).entries, [])
  const listB = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentB}`, { method: 'GET' }),
  )
  assert.strictEqual((await readJson(listB)).entries.length, 1)
})

test('memory: delete all with a teamId only deletes that team’s entries', async () => {
  const agentId = await seedAgent()
  authA()
  await addEntry(agentId, 'Agent fact.')
  await addEntry(agentId, 'Team 1 fact.', { teamId: 'team-1' })
  await addEntry(agentId, 'Team 2 fact.', { teamId: 'team-2' })
  const del = await memory.DELETE(
    req(`http://localhost:3000/api/memory?agentId=${agentId}&teamId=team-1`, { method: 'DELETE' }),
  )
  assert.strictEqual((await readJson(del)).deleted, 1)
  const list = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}`, { method: 'GET' }),
  )
  assert.strictEqual((await readJson(list)).entries.length, 1)
  const team2 = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}&teamId=team-2`, { method: 'GET' }),
  )
  assert.strictEqual((await readJson(team2)).entries.length, 1)
})

test('memory: sweep removes expired entries only', async () => {
  const agentId = await seedAgent()
  authA()
  const fresh = await addEntry(agentId, 'Still good.')
  await dbFake.__db.collection('agent_memory').insertOne({
    _id: new ObjectId(),
    userId: USER,
    agentId,
    scope: 'agent',
    kind: 'fact',
    text: 'Long gone.',
    retentionDays: 1,
    expiresAt: new Date(Date.now() - 1000),
    createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(Date.now() - 1000),
  })
  const sweep = await memory.POST(req('http://localhost:3000/api/memory/sweep', { body: {} }))
  const sweepBody = await readJson(sweep)
  assert.strictEqual(sweep.status, 200, JSON.stringify(sweepBody))
  assert.strictEqual(sweepBody.deletedExpired, 1)
  const list = await memory.GET(
    req(`http://localhost:3000/api/memory?agentId=${agentId}`, { method: 'GET' }),
  )
  const entries = (await readJson(list)).entries
  assert.strictEqual(entries.length, 1)
  assert.strictEqual(entries[0].id, fresh.id)
})

test('memory: retentionDays sets the expiry', async () => {
  const agentId = await seedAgent()
  authA()
  const before = Date.now()
  const entry = await addEntry(agentId, 'Short memory.', { retentionDays: 7 })
  const expires = new Date(entry.expiresAt).getTime()
  assert.ok(
    Math.abs(expires - before - 7 * 24 * 60 * 60 * 1000) < 10_000,
    `expiry off: ${entry.expiresAt}`,
  )
})
