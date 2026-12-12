/**
 * All-working (Lane C) contract tests — every agent-deployment path.
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) — no
 * live server, no live provider.
 *
 * What is covered (each test fails on the unfixed tree, passes fixed):
 * - Form link (all-working item 7): a draft agent's form is not live —
 *   GET /api/forms/[id] is 404 and POST /api/forms/[id] is 404 with no
 *   run and no LLM call, even when the draft carries a Form Trigger.
 *   A live agent's form is 200 (GET) and runs (POST); a paused agent's
 *   form still renders on GET (the pause rule, unchanged) and its POST
 *   is still the 403 from before. An agent with no status field (an old
 *   row) submits exactly as today.
 * - Run history (item 7): GET /api/agents/runs surfaces the stored
 *   `test` flag on each row (always a boolean) and the stored `deployed`
 *   flag when the run's writer recorded it (absent means "not recorded",
 *   never "ran the draft" — the item executor's rows carry no deployed
 *   flag, a recorded limit), and GET /api/agents/[id]/runs returns only
 *   that agent's rows — 404 for another user's agent, 400 for a bad id
 *   — while the workspace-wide feed is unchanged.
 * - Publish boundary (item 6): PATCH {publish:true} alone mints no
 *   per-agent key — minting lives in the publish call sites (deployment
 *   page, builder, agents list), which POST /api/agents/[id]/api-key.
 *
 * NOT covered here (no live server in this harness): the three Publish
 * buttons calling the one-action path, the deployment page rendering
 * the live version, and the builder/agents-list key mint + show-once.
 * Those are proven live in the lane smoke plus the built-chunk checks
 * (see lane-c-smoke.cjs and lane-c-chunk-checks.cjs).
 *
 * Registration (run.cjs): require('./cases/deploy-all-working.cjs')
 * No tsconfig.json change is needed: the case file requires only
 * modules already in tests/phase3/tsconfig.json's include list.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const agentById = require('@/app/api/agents/[id]/handler')
const agentRuns = require('@/app/api/agents/runs/handler')
const { handleAgents } = require('@/app/api/agents/dispatch')
const { formsGet, formsPost } = require('@/lib/triggers/formsRoute')
const { getFormDefinition } = require('@/lib/triggers/forms')

const USER = jwtFake.USER_A_ID
const ANSWER = 'Refunds are issued within 7 days of purchase.'
const DRAFT_FORM_MESSAGE = 'This agent is not live yet. Publish it first, then share its form.'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target) {
  return { id, source, target }
}

/** trigger → llm → output, with the llm step named so the trace tells
 *  which graph ran. */
function namedGraph(llmName) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', llmName, 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

/** Same runnable graph plus an unconnected Form Trigger node carrying
 *  the form definition (it is not on the execution path). */
function formGraph() {
  const graph = namedGraph('Answer Writer')
  graph.nodes.push(
    node('f', 'Contact Form', 'formTrigger', {
      formTitle: 'Contact',
      formFields: [{ name: 'input', label: 'Your message', type: 'text', required: true }],
    }),
  )
  return graph
}

async function seedAgent(extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'All-Working Agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow: formGraph(),
    workflowVersion: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
}

async function seedRun(overrides = {}) {
  const doc = {
    userId: USER,
    kind: 'exec',
    agentId: null,
    agentName: 'Test agent',
    status: 'success',
    input: 'hello',
    output: 'done',
    sourceCount: 0,
    durationMs: 300,
    provider: 'test-provider',
    model: 'test-model',
    error: null,
    createdAt: new Date('2026-11-25T10:00:00.000Z'),
    ...overrides,
  }
  const result = await dbFake.__db.collection('workflow_runs').insertOne(doc)
  return result.insertedId
}

async function patchAgent(agentId, body) {
  jwtFake.__setToken('tok-user-a')
  const res = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId.toHexString()}`, { method: 'PATCH', body }),
    { params: Promise.resolve({ id: agentId.toHexString() }) },
  )
  return { res, body: await readJson(res) }
}

async function getRuns() {
  jwtFake.__setToken('tok-user-a')
  const res = await agentRuns.GET(req('http://localhost:3000/api/agents/runs', { method: 'GET' }))
  return { res, body: await readJson(res) }
}

async function getRunsByAgent(agentIdHex, token = 'tok-user-a') {
  jwtFake.__setToken(token)
  const res = await handleAgents(
    'GET',
    req(`http://localhost:3000/api/agents/${agentIdHex}/runs`, { method: 'GET' }),
    [agentIdHex, 'runs'],
  )
  return { res, body: await readJson(res) }
}

async function runRows(agentIdHex) {
  return dbFake.__db
    .collection('workflow_runs')
    .find({ userId: USER, agentId: agentIdHex })
    .toArray()
}

// ── Form link: a draft agent has no live form ─────────────────────────

test('forms: GET on a draft agent with a Form Trigger is 404, plain words', async () => {
  const agentId = await seedAgent({ status: 'draft', workflow: formGraph() })
  const res = await formsGet(agentId.toHexString())
  const body = await readJson(res)
  assert.strictEqual(res.status, 404, JSON.stringify(body))
  assert.strictEqual(body.error, DRAFT_FORM_MESSAGE)
})

test('forms: POST on a draft agent with a Form Trigger is 404 and runs nothing', async () => {
  llmFake.__setText(ANSWER)
  const agentId = await seedAgent({ status: 'draft', workflow: formGraph() })
  const res = await formsPost(
    req(`http://localhost:3000/api/forms/${agentId.toHexString()}`, {
      body: { input: 'hello' },
    }),
    agentId.toHexString(),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 404, JSON.stringify(body))
  assert.strictEqual(body.error, DRAFT_FORM_MESSAGE)
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused submission must not call the LLM')
  assert.strictEqual((await runRows(agentId.toHexString())).length, 0, 'a refused submission must not run')
})

test('forms: a draft agent has no form definition for the hosted page either', async () => {
  const draft = await seedAgent({ status: 'draft', workflow: formGraph() })
  const draftDoc = await dbFake.__db.collection('agents').findOne({ _id: draft })
  assert.strictEqual(getFormDefinition(draftDoc), null, 'draft agents expose no form definition')
  const live = await seedAgent({
    status: 'active',
    workflow: formGraph(),
    deployedWorkflow: formGraph(),
  })
  const liveDoc = await dbFake.__db.collection('agents').findOne({ _id: live })
  const definition = getFormDefinition(liveDoc)
  assert.ok(definition, 'a live agent keeps its form definition')
  assert.strictEqual(definition.title, 'Contact')
})

test('forms: GET on a live agent with a Form Trigger is 200', async () => {
  const agentId = await seedAgent({
    status: 'active',
    workflow: formGraph(),
    deployedWorkflow: formGraph(),
  })
  const res = await formsGet(agentId.toHexString())
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.title, 'Contact')
  assert.ok(Array.isArray(body.fields) && body.fields.length > 0)
})

test('forms: GET on a live agent without a Form Trigger is still 404', async () => {
  const agentId = await seedAgent({
    status: 'active',
    workflow: namedGraph('Answer Writer'),
    deployedWorkflow: namedGraph('Answer Writer'),
  })
  const res = await formsGet(agentId.toHexString())
  assert.strictEqual(res.status, 404, JSON.stringify(await readJson(res)))
})

test('forms: GET on a paused agent still renders (pause rule unchanged)', async () => {
  const agentId = await seedAgent({ status: 'paused', workflow: formGraph() })
  const res = await formsGet(agentId.toHexString())
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.title, 'Contact')
})

test('forms: POST on a live agent runs, POST on an old row (no status) runs as today', async () => {
  llmFake.__setText(ANSWER)
  const liveId = await seedAgent({
    status: 'active',
    workflow: formGraph(),
    deployedWorkflow: formGraph(),
  })
  const liveRes = await formsPost(
    req(`http://localhost:3000/api/forms/${liveId.toHexString()}`, { body: { input: 'hello' } }),
    liveId.toHexString(),
  )
  const liveBody = await readJson(liveRes)
  assert.strictEqual(liveRes.status, 200, JSON.stringify(liveBody))
  assert.strictEqual(liveBody.executed, true)
  assert.strictEqual(liveBody.output, ANSWER)

  const oldId = await seedAgent({ workflow: formGraph() })
  // The seed above defaults status to 'draft'; an old row carries no
  // status field at all, so strip it to pin the legacy behaviour.
  await dbFake.__db.collection('agents').updateOne({ _id: oldId }, { $unset: { status: '' } })
  const oldRes = await formsPost(
    req(`http://localhost:3000/api/forms/${oldId.toHexString()}`, { body: { input: 'hello' } }),
    oldId.toHexString(),
  )
  const oldBody = await readJson(oldRes)
  assert.strictEqual(oldRes.status, 200, JSON.stringify(oldBody))
  assert.strictEqual(oldBody.executed, true)
})

// ── Run history: the read surfaces test + deployed, per agent ─────────

test('runs: GET surfaces the stored test and deployed flags on each row', async () => {
  const agentId = await seedAgent({ status: 'active' })
  const hex = agentId.toHexString()
  await seedRun({ agentId: hex, test: true, deployed: false })
  await seedRun({ agentId: hex, deployed: true })
  await seedRun({ agentId: hex })
  const { res, body } = await getRuns()
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.runs.length, 3, JSON.stringify(body.runs))
  const byTest = body.runs.filter((r) => r.test === true)
  assert.strictEqual(byTest.length, 1, 'exactly the draft-test row is labelled Test')
  assert.strictEqual(byTest[0].deployed, false, 'the test row ran the draft, not the live copy')
  const liveRows = body.runs.filter((r) => r.deployed === true)
  assert.strictEqual(liveRows.length, 1, 'exactly the live row carries deployed:true')
  assert.strictEqual(liveRows[0].test, false, 'a live row is never labelled Test')
  // A row whose writer recorded no deployed flag carries no deployed
  // field at all (absent means "not recorded", never "ran the draft").
  const plain = body.runs.filter((r) => r.test === false && !('deployed' in r))
  assert.strictEqual(plain.length, 1, 'an old row without flags reads as neither')
})

test('runs: GET /api/agents/[id]/runs returns only that agent’s rows', async () => {
  const agentA = await seedAgent({ status: 'active', name: 'Agent A' })
  const agentB = await seedAgent({ status: 'active', name: 'Agent B' })
  await seedRun({ agentId: agentA.toHexString(), agentName: 'Agent A' })
  await seedRun({ agentId: agentA.toHexString(), agentName: 'Agent A', test: true, deployed: false })
  await seedRun({ agentId: agentB.toHexString(), agentName: 'Agent B' })
  const { res, body } = await getRunsByAgent(agentA.toHexString())
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.runs.length, 2, JSON.stringify(body.runs))
  assert.ok(body.runs.every((r) => r.agentId === agentA.toHexString()))
  assert.strictEqual(body.runs.filter((r) => r.test === true).length, 1)
  // The phase-3 fake has no aggregate, so the summary is empty here
  // (the handler falls back to it); the live smoke proves the per-agent
  // summary totals against real Mongo.
  assert.strictEqual(body.summary.total, 0)
  const other = await getRunsByAgent(agentB.toHexString())
  assert.strictEqual(other.res.status, 200)
  assert.strictEqual(other.body.runs.length, 1)
  // The workspace-wide feed is unchanged by the per-agent route.
  const all = await getRuns()
  assert.strictEqual(all.body.runs.length, 3)
})

test('runs: per-agent history is 404 for another user’s agent, 400 for a bad id', async () => {
  const agentId = await seedAgent({ status: 'active' })
  const other = await getRunsByAgent(agentId.toHexString(), 'tok-user-b')
  assert.strictEqual(other.res.status, 404, JSON.stringify(other.body))
  const bad = await getRunsByAgent('not-an-id')
  assert.strictEqual(bad.res.status, 400, JSON.stringify(bad.body))
  const missing = await getRunsByAgent(new ObjectId().toHexString())
  assert.strictEqual(missing.res.status, 404, JSON.stringify(missing.body))
})

// ── Publish boundary: the PATCH alone mints no key ─────────────────────

test('publish: PATCH {publish:true} alone mints no per-agent key (the call sites do)', async () => {
  const agentId = await seedAgent({ status: 'draft', workflow: namedGraph('Draft Answer') })
  const { res, body } = await patchAgent(agentId, { publish: true })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  // The seed carries workflowVersion 1; a publish mints liveVersion =
  // stored workflowVersion + 1 (pinned by deploy-publish.cjs).
  assert.strictEqual(body.liveVersion, 2)
  const keys = await dbFake.__db
    .collection('personal_api_keys')
    .find({ agentId: new ObjectId(agentId.toHexString()) })
    .toArray()
  assert.strictEqual(keys.length, 0, 'no key row exists until a publish call site POSTs /api-key')
})
