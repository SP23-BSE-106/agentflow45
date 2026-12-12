/**
 * AgentFlow Teams tests (AF-015) — team runs, nested asks, team chat.
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) — no
 * live server, no live provider.
 *
 * Covered here:
 * - Team runs: a member runs a team agent; the team run records who
 *   started it, which agent ran, and its result; members list runs.
 * - Nested asks (req 4): a team agent asking a second agent shows the
 *   nested run's name/answer/link (askedAgent) on the parent team run;
 *   A→B→C nests to depth 2; a self-ask is refused honestly with no
 *   child run and no infinite loop.
 * - Team chat (req 3): two team agents chat on a member's task through
 *   the existing runAgentChat plumbing (team-scoped loadAgents/runTurn
 *   deps); the transcript is visible to every member via the team runs
 *   list; non-members get 403, wrong-team agents 404, self-chat 400.
 * - The engine's own depth/self guards are NOT re-tested here (they
 *   live in agent-to-agent-runtime.cjs); these tests prove the team
 *   entry points honour them end to end.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const teams = require('@/app/api/teams/handler')

const USER_A = jwtFake.USER_A_ID
const USER_B = jwtFake.USER_B_ID
const B_ANSWER = 'Refunds are issued within 7 days of purchase.'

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

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

/** A light whole agent: trigger → answer LLM → output. */
function lightGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

/** A graph that asks another agent (legacy executeWorkflow node). */
function askGraph(targetId) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Ask agent', 'executeWorkflow', { workflowId: targetId }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
}

async function seedAgent(name, workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: extra.userId || USER_A,
    name,
    prompt: `You are ${name}.`,
    systemPrompt: `You are ${name}.`,
    status: 'draft',
    workflow: workflow === undefined ? lightGraph() : workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId.toHexString()
}

async function createTeamWithMember() {
  asUserA()
  const created = await call('POST', [], { name: 'Support Team' })
  assert.strictEqual(created.status, 201)
  const team = await readJson(created)
  // AF-020 (merge-3): adding a member is seat-gated — the Free plan
  // holds 1 seat (just the owner), so the owner here is Pro. The
  // Free-owner refusal itself is proven in billing-gates.cjs.
  const DAY = 24 * 60 * 60 * 1000
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(USER_A),
    email: 'a@example.com',
    passwordHash: 'test-hash',
    emailVerified: true,
    subscriptionPlan: 'pro',
    subscriptionStatus: 'active',
    subscriptionEndsAt: new Date(Date.now() + 20 * DAY),
    createdAt: new Date(),
  })
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(USER_B),
    email: 'b@example.com',
    passwordHash: 'test-hash',
    emailVerified: true,
    createdAt: new Date(),
  })
  const added = await call('POST', [team._id, 'members'], { userId: USER_B })
  assert.strictEqual(added.status, 201)
  return team
}

async function shareAgent(teamId, agentId) {
  asUserA()
  const res = await call('POST', [teamId, 'agents'], { agentId })
  const shareBody = await readJson(res)
  assert.strictEqual(res.status, 200, `share agent: ${JSON.stringify(shareBody)}`)
}

async function childRuns(agentId, parentRunId) {
  // Child rows link back with parentRunId == the asking run's id (the
  // id runWorkflow generates up front). Filtering on kind: 'exec'
  // would MISS children whose run took the item-executor path (their
  // rows carry no kind) — the A→B→C chain proved that: B's row has no
  // kind, C's (legacy graph) does. The parent link is the exact filter.
  const filter = { userId: USER_A, agentId }
  if (parentRunId) filter.parentRunId = parentRunId
  return dbFake.__db
    .collection('workflow_runs')
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray()
}

// ── Team runs ────────────────────────────────────────────────────────

test('teams runs: a member runs a team agent; the record names the starter and the agent', async () => {
  const team = await createTeamWithMember()
  const agentId = await seedAgent('Support Agent')
  await shareAgent(team._id, agentId)
  llmFake.__setText('Hello! How can I help you today?')

  asUserB()
  const res = await call('POST', [team._id, 'runs'], { agentId, input: 'Hi there' })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, `start run: ${JSON.stringify(body)}`)
  assert.strictEqual(body.ok, true)
  assert.ok(body.output.includes('Hello! How can I help'), `output: ${body.output}`)
  const run = body.teamRun
  assert.strictEqual(run.kind, 'run')
  assert.strictEqual(run.teamId, team._id)
  assert.strictEqual(run.agentId, agentId)
  assert.strictEqual(run.agentName, 'Support Agent')
  assert.strictEqual(run.startedBy, USER_B, 'the member who started it — not the agent owner')
  assert.strictEqual(run.status, 'success')
  assert.strictEqual(run.input, 'Hi there')
  assert.ok(run.runId, 'links to the engine workflow_runs row')
  assert.ok(Array.isArray(run.steps) && run.steps.length > 0, 'steps recorded')

  // The engine row exists and agrees with the team record.
  const engineRow = await dbFake.__db.collection('workflow_runs').findOne({ _id: new ObjectId(run.runId) })
  assert.ok(engineRow, 'engine run row exists')
  assert.strictEqual(engineRow.userId, USER_A, 'the engine run belongs to the agent owner')

  // The other member (the owner) sees the same run in the team list.
  asUserA()
  const listed = await call('GET', [team._id, 'runs'])
  assert.strictEqual(listed.status, 200)
  const runs = await readJson(listed)
  assert.strictEqual(runs.length, 1)
  assert.strictEqual(runs[0].startedBy, USER_B)
  const one = await call('GET', [team._id, 'runs', run._id])
  assert.strictEqual(one.status, 200)
  assert.strictEqual((await readJson(one))._id, run._id)
})

test('teams runs: non-members cannot start or list runs; non-team agents cannot run', async () => {
  const team = await createTeamWithMember()
  const agentId = await seedAgent('Support Agent')
  await shareAgent(team._id, agentId)
  const personalId = await seedAgent('Personal Agent')

  asUserB()
  const foreign = await call('POST', [team._id, 'runs'], { agentId: personalId, input: 'hi' })
  assert.strictEqual(foreign.status, 404, 'a personal agent is not a team agent')
  const noInput = await call('POST', [team._id, 'runs'], { agentId, input: '   ' })
  assert.strictEqual(noInput.status, 400)

  // Remove B from the team: both start and list are refused, no data.
  asUserA()
  const removed = await call('DELETE', [team._id, 'members'], { userId: USER_B })
  assert.strictEqual(removed.status, 200)
  asUserB()
  const start = await call('POST', [team._id, 'runs'], { agentId, input: 'hi' })
  assert.strictEqual(start.status, 403)
  const list = await call('GET', [team._id, 'runs'])
  assert.strictEqual(list.status, 403)
  assert.ok(!(await readJson(list)).length, 'no runs leak to a non-member')
})

// ── Nested asks (req 4) ──────────────────────────────────────────────

test('teams runs: a nested ask shows the nested run name, answer and link on the parent run', async () => {
  const team = await createTeamWithMember()
  const bId = await seedAgent('Billing Agent', lightGraph())
  const aId = await seedAgent('Asking Agent', askGraph(bId))
  await shareAgent(team._id, bId)
  await shareAgent(team._id, aId)
  llmFake.__setText(B_ANSWER)

  asUserB()
  const res = await call('POST', [team._id, 'runs'], { agentId: aId, input: 'What is the refund policy?' })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, `nested ask run: ${JSON.stringify(body)}`)
  assert.strictEqual(body.ok, true)
  assert.ok(body.output.includes(B_ANSWER), `parent output carries B's answer: ${body.output}`)
  const run = body.teamRun
  const askStep = (run.steps ?? []).find((step) => step.askedAgent)
  assert.ok(askStep, 'a step names the agent that was asked')
  assert.strictEqual(askStep.askedAgent.agentId, bId)
  assert.strictEqual(askStep.askedAgent.agentName, 'Billing Agent')
  assert.ok(askStep.askedAgent.runId, 'the step links to the nested run')

  // The nested run row exists, answers B's question, and links back to
  // the parent run — the link on the parent step resolves to a real row.
  const children = await childRuns(bId, run.runId)
  assert.strictEqual(children.length, 1)
  assert.strictEqual(String(children[0]._id), askStep.askedAgent.runId)
  assert.strictEqual(children[0].parentRunId, run.runId)
})

test('teams runs: A→B→C nests to depth 2; a self-ask is refused with no child run', async () => {
  const team = await createTeamWithMember()
  const cId = await seedAgent('Policy Agent', lightGraph())
  const bId = await seedAgent('Billing Agent', askGraph(cId))
  const aId = await seedAgent('Asking Agent', askGraph(bId))
  await shareAgent(team._id, cId)
  await shareAgent(team._id, bId)
  await shareAgent(team._id, aId)
  llmFake.__setText(B_ANSWER)

  asUserB()
  const res = await call('POST', [team._id, 'runs'], { agentId: aId, input: 'What is the refund policy?' })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, `depth-2 run: ${JSON.stringify(body)}`)
  assert.strictEqual(body.ok, true)
  assert.ok(body.output.includes(B_ANSWER), 'the depth-2 answer reaches the parent output')
  // B's own child row carries the ask of C — the chain is A→B→C.
  const bChildren = await childRuns(bId, body.teamRun.runId)
  assert.strictEqual(bChildren.length, 1)
  const bSteps = bChildren[0].steps ?? []
  const askC = bSteps.find((step) => step.askedAgent)
  assert.ok(askC, 'B asked C')
  assert.strictEqual(askC.askedAgent.agentId, cId)
  const cChildren = await childRuns(cId, String(bChildren[0]._id))
  assert.strictEqual(cChildren.length, 1)
  assert.strictEqual(askC.askedAgent.runId, String(cChildren[0]._id), 'B’s step links to C’s real run row')

  // Self-ask: A asks A. The guard refuses it; no child run is created
  // for the self-ask and the failure is recorded honestly, not hidden.
  const selfId = await seedAgent('Loopy Agent', askGraph('SELF'))
  // Point the graph at itself (seeded before the id existed).
  await dbFake.__db
    .collection('agents')
    .updateOne({ _id: new ObjectId(selfId) }, { $set: { workflow: askGraph(selfId) } })
  await shareAgent(team._id, selfId)
  asUserB()
  const selfRes = await call('POST', [team._id, 'runs'], { agentId: selfId, input: 'Talk to yourself' })
  const selfBody = await readJson(selfRes)
  assert.strictEqual(selfRes.status, 201, `self-ask run: ${JSON.stringify(selfBody)}`)
  assert.strictEqual(selfBody.ok, false, 'the self-ask run fails honestly')
  const selfSteps = selfBody.teamRun.steps ?? []
  const failedStep = selfSteps.find((step) => step.status === 'failed')
  assert.ok(failedStep, 'a step records the failure')
  assert.ok(
    (failedStep.error ?? failedStep.summary ?? '').includes('cannot ask itself'),
    `the refusal names the rule: ${JSON.stringify(failedStep)}`,
  )
  const selfChildren = await childRuns(selfId, selfBody.teamRun.runId)
  assert.strictEqual(selfChildren.length, 0, 'no child run for a self-ask')
})

// ── Team chat (req 3) ────────────────────────────────────────────────

test('teams chat: two team agents chat on a task; the transcript is visible to the team', async () => {
  const team = await createTeamWithMember()
  const aId = await seedAgent('Research Agent', lightGraph())
  const bId = await seedAgent('Writer Agent', lightGraph())
  await shareAgent(team._id, aId)
  await shareAgent(team._id, bId)
  llmFake.__setText(JSON.stringify({ kind: 'final', text: 'Draft: refunds within 7 days.' }))

  asUserB()
  const res = await call('POST', [team._id, 'chat'], {
    agentId: aId,
    secondAgentId: bId,
    task: 'Draft the refund policy reply.',
  })
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, `start chat: ${JSON.stringify(body)}`)
  assert.strictEqual(body.status, 'completed')
  assert.ok(body.finalText.includes('refunds within 7 days'), `final text: ${body.finalText}`)
  assert.ok(body.exchanges >= 1, 'at least one exchange happened')
  const run = body.teamRun
  assert.strictEqual(run.kind, 'chat')
  assert.strictEqual(run.startedBy, USER_B)
  assert.strictEqual(run.agentId, aId)
  assert.strictEqual(run.secondAgentId, bId)
  assert.ok(Array.isArray(run.transcript) && run.transcript.length >= 1, 'transcript recorded')
  assert.ok(
    run.transcript.some((entry) => entry.text.includes('refunds within 7 days')),
    'the transcript carries the answer',
  )
  assert.ok(run.runId, 'the chat links to its engine run row')

  // The other member reads the same transcript from the team runs list.
  asUserA()
  const listed = await call('GET', [team._id, 'runs'])
  const chats = (await readJson(listed)).filter((entry) => entry.kind === 'chat')
  assert.strictEqual(chats.length, 1)
  assert.strictEqual(chats[0].transcript.length, run.transcript.length)
  assert.strictEqual(chats[0].transcript[0].text, run.transcript[0].text)
})

test('teams chat: non-members, wrong-team agents and self-chat are refused', async () => {
  const team = await createTeamWithMember()
  const aId = await seedAgent('Research Agent', lightGraph())
  const bId = await seedAgent('Writer Agent', lightGraph())
  const outsiderId = await seedAgent('Outsider Agent', lightGraph())
  await shareAgent(team._id, aId)
  await shareAgent(team._id, bId)
  llmFake.__setText(JSON.stringify({ kind: 'final', text: 'Done.' }))

  asUserB()
  const outsider = await call('POST', [team._id, 'chat'], {
    agentId: aId,
    secondAgentId: outsiderId,
    task: 'Work together.',
  })
  assert.strictEqual(outsider.status, 404, 'an agent outside the team cannot join a team chat')
  const self = await call('POST', [team._id, 'chat'], { agentId: aId, secondAgentId: aId, task: 'Talk to yourself.' })
  assert.strictEqual(self.status, 400)
  const noTask = await call('POST', [team._id, 'chat'], { agentId: aId, secondAgentId: bId, task: '   ' })
  assert.strictEqual(noTask.status, 400)

  // Remove B: the chat endpoint refuses with 403 and no run is recorded.
  asUserA()
  assert.strictEqual((await call('DELETE', [team._id, 'members'], { userId: USER_B })).status, 200)
  asUserB()
  const forbidden = await call('POST', [team._id, 'chat'], { agentId: aId, secondAgentId: bId, task: 'Work together.' })
  assert.strictEqual(forbidden.status, 403)
  const runs = await dbFake.__db.collection('team_runs').find({ teamId: team._id }).toArray()
  assert.strictEqual(runs.length, 0, 'no chat was recorded for the refused start')
})
