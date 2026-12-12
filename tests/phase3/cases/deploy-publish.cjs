/**
 * One-click deployment (Lane A, D1/D2/D4/D5/D6) contract tests.
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) — no
 * live server, no live provider.
 *
 * What is covered:
 * - Pure helpers (src/lib/agents/status.ts): agentLiveLabel is
 *   Live / Paused / Never live; isAgentLive is true only for an active
 *   agent with a deployed snapshot that has steps; the draft-not-live
 *   message is the frozen plain-words refusal.
 * - loadRunnableAgent test mode (D4): a test load serves the DRAFT
 *   graph of a published agent (deployed false); a normal load serves
 *   the deployed snapshot (deployed true). A paused agent still refuses
 *   in test mode.
 * - runWorkflow test mode (D4): a test run executes the draft graph
 *   (trace names the draft's steps, deployed false), its run row is
 *   labelled test: true, and the deployed snapshot is untouched. A live
 *   run executes the deployed snapshot (deployed true) and its row
 *   carries no test label. The item-executor path labels its own row
 *   too, while a nested ask-agent call it makes stays unlabelled.
 * - PATCH /api/agents/[id] publish (D1): { publish: true } snapshots
 *   the draft as the new live version AND activates it, stamps
 *   liveVersion + deployedAt, and mints a version row marked Published.
 *   Publishing with no steps is a 409. A plain save never changes the
 *   live state (amendment A-L1): saving a new draft keeps the agent live
 *   and the old snapshot in place.
 * - Toggle (D1): pausing and starting again never re-snapshots — the
 *   live copy, the live version and the deployed time are unchanged.
 *   First activation (a draft flipped active) snapshots as its first
 *   live version. Publishing a paused agent switches it on.
 * - Restore + publish round-trip (D6): restoring an old version makes
 *   a new draft and leaves the live copy alone; publishing that draft
 *   makes the restored version live.
 * - Per-agent key scoping (coordinator amendment A2, check V2b): a key
 *   row carrying an agentId authorizes only that agent — a match runs
 *   (200), a mismatch is a 401, and a per-agent key presented without
 *   an agentId (a guest-style body) is a 401. A manual key (no agentId
 *   on the row) still runs any of the owner's agents, as today. The
 *   key row's agentId may be stored as an ObjectId (Lane B's real
 *   shape) or as a hex string — both are scoped the same way.
 *
 * NOT covered here (no live server in this harness): the HTTP shape of
 * the public gate — POST /api/execute with an API key answering 404
 * for a draft or paused agent, and the builder's one-action publish
 * from the page. Those are proven live in the lane smoke (V1–V5).
 *
 * Registration (run.cjs): require('./cases/deploy-publish.cjs')
 * No tsconfig.json change is needed: the case file requires only
 * modules already in tests/phase3/tsconfig.json's include list.
 */
'use strict'

const crypto = require('node:crypto')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runWorkflow, loadRunnableAgent } = require('@/lib/workflow/runWorkflow')
const {
  DRAFT_NOT_LIVE_MESSAGE,
  agentLiveLabel,
  isAgentLive,
} = require('@/lib/agents/status')
const agentById = require('@/app/api/agents/[id]/handler')
const versions = require('@/app/api/agents/versions/handler')
const executeRoute = require('@/app/api/execute/handler')

const USER = jwtFake.USER_A_ID
const ANSWER = 'Refunds are issued within 7 days of purchase.'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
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

async function seedAgent(extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'Publish Agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow: namedGraph('Draft Answer'),
    workflowVersion: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId.toHexString()
}

async function storedAgent(agentId) {
  return dbFake.__db
    .collection('agents')
    .findOne({ _id: new ObjectId(agentId), userId: USER })
}

async function runsFor(agentId) {
  return dbFake.__db
    .collection('workflow_runs')
    .find({ userId: USER, agentId, kind: 'exec' })
    .sort({ createdAt: -1 })
    .toArray()
}

async function patchAgent(agentId, body) {
  jwtFake.__setToken('tok-user-a')
  const res = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId}`, { method: 'PATCH', body }),
    { params: Promise.resolve({ id: agentId }) },
  )
  return { res, body: await readJson(res) }
}

async function versionsFor(agentId) {
  return dbFake.__db
    .collection('agent_versions')
    .find({ userId: USER, agentId })
    .sort({ version: -1 })
    .toArray()
}

// ── Helpers (pure) ─────────────────────────────────────────────────────

test('live label: active is Live, paused is Paused, anything else is Never live', () => {
  assert.strictEqual(agentLiveLabel('active'), 'Live')
  assert.strictEqual(agentLiveLabel('paused'), 'Paused')
  assert.strictEqual(agentLiveLabel('draft'), 'Never live')
  assert.strictEqual(agentLiveLabel(null), 'Never live')
  assert.strictEqual(agentLiveLabel(undefined), 'Never live')
  assert.strictEqual(agentLiveLabel('something-else'), 'Never live')
})

test('isAgentLive: only an active agent with a deployed snapshot is live', () => {
  const live = { status: 'active', deployedWorkflow: namedGraph('Live Answer') }
  assert.strictEqual(isAgentLive(live), true)
  assert.strictEqual(isAgentLive({ status: 'active' }), false, 'active with no snapshot is not live')
  assert.strictEqual(
    isAgentLive({ status: 'active', deployedWorkflow: { nodes: [], edges: [] } }),
    false,
    'active with an empty snapshot is not live',
  )
  assert.strictEqual(
    isAgentLive({ status: 'paused', deployedWorkflow: namedGraph('Live Answer') }),
    false,
    'paused is not live',
  )
  assert.strictEqual(isAgentLive({ status: 'draft' }), false)
  assert.strictEqual(isAgentLive({}), false)
  assert.strictEqual(isAgentLive(null), false)
  assert.strictEqual(isAgentLive(undefined), false)
  assert.strictEqual(
    DRAFT_NOT_LIVE_MESSAGE,
    'This agent is not live yet. Publish it first, then call it again.',
  )
})

// ── loadRunnableAgent: test mode serves the draft ──────────────────────

test('load: test mode serves the draft of a published agent, live mode serves the snapshot', async () => {
  const agentId = await seedAgent({
    status: 'active',
    workflow: namedGraph('Draft Answer'),
    deployedWorkflow: namedGraph('Live Answer'),
  })
  const tested = await loadRunnableAgent(dbFake.__db, USER, agentId, { test: true })
  assert.ok(!('error' in tested), `test load must succeed: ${JSON.stringify(tested)}`)
  assert.strictEqual(tested.deployed, false, 'a test run is never the deployed copy')
  assert.ok(
    tested.graph.nodes.some((n) => n.name === 'Draft Answer'),
    'test load must serve the draft graph',
  )
  assert.ok(
    !tested.graph.nodes.some((n) => n.name === 'Live Answer'),
    'test load must not serve the live graph',
  )
  const live = await loadRunnableAgent(dbFake.__db, USER, agentId)
  assert.ok(!('error' in live), `live load must succeed: ${JSON.stringify(live)}`)
  assert.strictEqual(live.deployed, true, 'a live load serves the deployed snapshot')
  assert.ok(
    live.graph.nodes.some((n) => n.name === 'Live Answer'),
    'live load must serve the live graph',
  )
})

test('load: a paused agent still refuses in test mode', async () => {
  const agentId = await seedAgent({ status: 'paused' })
  const loaded = await loadRunnableAgent(dbFake.__db, USER, agentId, { test: true })
  assert.ok('error' in loaded, 'a paused agent must not load, test or not')
  assert.strictEqual(loaded.error, 'This agent is paused.')
  assert.strictEqual(loaded.status, 403)
})

// ── runWorkflow: test runs the draft, labels the row, spares the live ──

test('run: a test run executes the draft, labels the row Test, and leaves the live copy alone', async () => {
  llmFake.__setText(ANSWER)
  const agentId = await seedAgent({
    status: 'active',
    workflow: namedGraph('Draft Answer'),
    deployedWorkflow: namedGraph('Live Answer'),
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: 'What is your refund policy?',
    test: true,
  })
  assert.strictEqual(result.ok, true, `test run must succeed: ${result.error}`)
  assert.strictEqual(result.output, ANSWER)
  assert.strictEqual(result.deployed, false, 'a test run never reports the deployed copy')
  const names = (result.trace ?? []).map((s) => s.name)
  assert.ok(names.includes('Draft Answer'), `trace must name the draft step: ${names.join(', ')}`)
  assert.ok(!names.includes('Live Answer'), `trace must not name the live step: ${names.join(', ')}`)
  const rows = await runsFor(agentId)
  assert.strictEqual(rows.length, 1, 'exactly one run row')
  assert.strictEqual(rows[0].test, true, 'the run row is labelled Test')
  const stored = await storedAgent(agentId)
  assert.ok(
    stored.deployedWorkflow.nodes.some((n) => n.name === 'Live Answer'),
    'the live snapshot is untouched by a test run',
  )
  assert.strictEqual(stored.status, 'active', 'a test run never changes the live state')
})

test('run: a live run executes the deployed snapshot and its row carries no Test label', async () => {
  llmFake.__setText(ANSWER)
  const agentId = await seedAgent({
    status: 'active',
    workflow: namedGraph('Draft Answer'),
    deployedWorkflow: namedGraph('Live Answer'),
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true, `live run must succeed: ${result.error}`)
  assert.strictEqual(result.deployed, true, 'a live run reports the deployed copy')
  const names = (result.trace ?? []).map((s) => s.name)
  assert.ok(names.includes('Live Answer'), `trace must name the live step: ${names.join(', ')}`)
  assert.ok(!names.includes('Draft Answer'), `trace must not name the draft step: ${names.join(', ')}`)
  const rows = await runsFor(agentId)
  assert.strictEqual(rows.length, 1, 'exactly one run row')
  assert.strictEqual(rows[0].test, undefined, 'a live run row carries no Test label')
})

test('run: a test run on a draft agent works and labels the row Test', async () => {
  llmFake.__setText(ANSWER)
  const agentId = await seedAgent()
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: 'What is your refund policy?',
    test: true,
  })
  assert.strictEqual(result.ok, true, `draft test run must succeed: ${result.error}`)
  assert.strictEqual(result.deployed, false)
  const rows = await runsFor(agentId)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].test, true)
})

test('run: a test run through the item executor labels its own row Test, not the nested call', async () => {
  // A asks B through a registry executeWorkflow node, so A's run takes
  // the item-executor branch — whose row is written inside
  // executeWorkflowItems, not by runWorkflow. The Test label lands on
  // A's row via the post-hoc update; B's nested run is not a test run.
  llmFake.__setText(ANSWER)
  const bId = await seedAgent({ name: 'Billing Agent' })
  const callerGraph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
  const aId = await seedAgent({ name: 'Asking Agent', workflow: callerGraph })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: aId,
    input: 'What is your refund policy?',
    test: true,
  })
  assert.strictEqual(result.ok, true, `item-path test run must succeed: ${result.error}`)
  assert.strictEqual(result.deployed, false)
  // The item executor's row carries no `kind` field (the runs read maps
  // a missing kind to exec), so this query drops the kind filter — the
  // row is still the asking agent's only row.
  const aRows = await dbFake.__db
    .collection('workflow_runs')
    .find({ userId: USER, agentId: aId })
    .sort({ createdAt: -1 })
    .toArray()
  assert.strictEqual(aRows.length, 1, 'exactly one run row for the asking agent')
  assert.strictEqual(aRows[0].test, true, 'the item-path run row is labelled Test')
  const bRows = await runsFor(bId)
  assert.strictEqual(bRows.length, 1, 'the nested call still records its row')
  assert.strictEqual(bRows[0].test, undefined, 'the nested call is not labelled Test')
})

// ── PATCH publish (D1) ─────────────────────────────────────────────────

test('publish: one action snapshots the draft, activates, stamps the live version, and marks the version row', async () => {
  const agentId = await seedAgent({ workflowVersion: 2 })
  const { res, body } = await patchAgent(agentId, { publish: true })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.status, 'active')
  assert.strictEqual(body.liveVersion, 3, 'the live version is the version this publish minted')
  assert.ok(body.deployedAt, 'deployedAt is stamped')
  assert.ok(
    body.deployedWorkflow.nodes.some((n) => n.name === 'Draft Answer'),
    'the deployed snapshot is the draft',
  )
  const stored = await storedAgent(agentId)
  assert.strictEqual(stored.status, 'active')
  assert.strictEqual(stored.liveVersion, 3)
  assert.strictEqual(stored.workflowVersion, 3)
  assert.strictEqual('publish' in stored, false, 'publish is never persisted to the agent doc')
  const minted = await versionsFor(agentId)
  const liveRow = minted.find((v) => v.version === 3)
  assert.ok(liveRow, 'the publish minted a version row')
  assert.strictEqual(liveRow.notes, 'Published')
  assert.strictEqual(liveRow.published, true)
})

test('publish: a draft with no steps cannot publish', async () => {
  const agentId = await seedAgent({ workflow: { nodes: [], edges: [] } })
  const { res, body } = await patchAgent(agentId, { publish: true })
  assert.strictEqual(res.status, 409, JSON.stringify(body))
  assert.ok(
    (body.error ?? '').includes('Add a step to the draft first'),
    `refusal must say so in plain words: ${body.error}`,
  )
  const stored = await storedAgent(agentId)
  assert.strictEqual(stored.status, 'draft', 'a refused publish changes nothing')
  assert.strictEqual(stored.deployedWorkflow, undefined, 'no snapshot is taken')
})

test('publish: a non-boolean publish value is a 400', async () => {
  const agentId = await seedAgent()
  const { res } = await patchAgent(agentId, { publish: 'yes' })
  assert.strictEqual(res.status, 400)
})

// ── Toggle never re-snapshots (D1) + saves preserve live state (A-L1) ───

test('toggle: pausing and starting again never re-snapshots the live copy', async () => {
  const agentId = await seedAgent({ workflowVersion: 1 })
  const published = await patchAgent(agentId, { publish: true })
  assert.strictEqual(published.res.status, 200, JSON.stringify(published.body))
  const firstDeployedAt = published.body.deployedAt
  // Edit the draft after publishing — the live copy must not move.
  const saved = await patchAgent(agentId, { workflow: namedGraph('Edited Draft') })
  assert.strictEqual(saved.res.status, 200, JSON.stringify(saved.body))
  assert.strictEqual(saved.body.status, 'active', 'a save never un-publishes a live agent (A-L1)')
  let stored = await storedAgent(agentId)
  assert.ok(
    stored.deployedWorkflow.nodes.some((n) => n.name === 'Draft Answer'),
    'a draft save leaves the live snapshot on the published graph',
  )
  assert.strictEqual(stored.liveVersion, 2, 'a draft save does not move the live version')
  // Pause, then start again: the toggle alone must not re-snapshot.
  const paused = await patchAgent(agentId, { status: 'paused' })
  assert.strictEqual(paused.res.status, 200, JSON.stringify(paused.body))
  stored = await storedAgent(agentId)
  assert.ok(
    stored.deployedWorkflow.nodes.some((n) => n.name === 'Draft Answer'),
    'pausing keeps the live snapshot',
  )
  const started = await patchAgent(agentId, { status: 'active' })
  assert.strictEqual(started.res.status, 200, JSON.stringify(started.body))
  stored = await storedAgent(agentId)
  assert.strictEqual(stored.status, 'active')
  assert.ok(
    stored.deployedWorkflow.nodes.some((n) => n.name === 'Draft Answer'),
    'starting again serves the old live snapshot, not the edited draft',
  )
  assert.ok(
    !stored.deployedWorkflow.nodes.some((n) => n.name === 'Edited Draft'),
    'the toggle never snapshots the edited draft',
  )
  assert.strictEqual(stored.liveVersion, 2, 'the toggle never moves the live version')
  assert.strictEqual(
    new Date(stored.deployedAt).toISOString(),
    firstDeployedAt,
    'the toggle never re-stamps the deployed time',
  )
})

test('save: a builder autosave that carries status draft never un-publishes a live agent (A-L1)', async () => {
  const agentId = await seedAgent({ workflowVersion: 1 })
  const published = await patchAgent(agentId, { publish: true })
  assert.strictEqual(published.res.status, 200, JSON.stringify(published.body))
  // The exact shape a builder save sends: the workflow plus the S2
  // paused-preservation ternary, which is 'draft' for a live agent.
  const saved = await patchAgent(agentId, {
    workflow: namedGraph('Edited Draft'),
    status: 'draft',
  })
  assert.strictEqual(saved.res.status, 200, JSON.stringify(saved.body))
  assert.strictEqual(saved.body.status, 'active', 'a draft status riding a save is dropped, the live status stands (A-L1)')
  const stored = await storedAgent(agentId)
  assert.ok(
    stored.deployedWorkflow.nodes.some((n) => n.name === 'Draft Answer'),
    'the save leaves the live snapshot on the published graph (A-L1)',
  )
  assert.strictEqual(stored.liveVersion, 2, 'the save does not move the live version (A-L1)')
  // A status-only 'draft' still un-publishes (the toggle's own job).
  const unpublished = await patchAgent(agentId, { status: 'draft' })
  assert.strictEqual(unpublished.res.status, 200, JSON.stringify(unpublished.body))
  assert.strictEqual(unpublished.body.status, 'draft', 'a status-only draft still un-publishes (A-L1)')
})

test('toggle: first activation snapshots as the first live version', async () => {
  const agentId = await seedAgent({ workflowVersion: 4 })
  const { res, body } = await patchAgent(agentId, { status: 'active' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.status, 'active')
  assert.strictEqual(body.liveVersion, 5)
  assert.ok(
    body.deployedWorkflow.nodes.some((n) => n.name === 'Draft Answer'),
    'first activation snapshots the draft',
  )
  const minted = await versionsFor(agentId)
  assert.strictEqual(minted.find((v) => v.version === 5)?.published, true)
})

test('publish: publishing a paused agent switches it on with the new draft', async () => {
  const agentId = await seedAgent({
    status: 'paused',
    workflow: namedGraph('New Draft'),
    deployedWorkflow: namedGraph('Live Answer'),
    workflowVersion: 7,
    liveVersion: 6,
  })
  const { res, body } = await patchAgent(agentId, { publish: true })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.status, 'active', 'publishing turns the workflow on even if it was off')
  assert.strictEqual(body.liveVersion, 8)
  assert.ok(
    body.deployedWorkflow.nodes.some((n) => n.name === 'New Draft'),
    'the new live copy is the published draft',
  )
})

// ── Restore + publish round-trip (D6) ──────────────────────────────────

test('restore then publish: the restored version becomes the live copy', async () => {
  const agentId = await seedAgent({
    status: 'active',
    workflow: namedGraph('Current Draft'),
    deployedWorkflow: namedGraph('Live Answer'),
    workflowVersion: 5,
    liveVersion: 5,
  })
  await dbFake.__db.collection('agent_versions').insertOne({
    userId: USER,
    agentId,
    version: 2,
    prompt: 'Answer briefly.',
    workflow: namedGraph('Old Version'),
    createdAt: new Date(),
  })
  jwtFake.__setToken('tok-user-a')
  const restoreRes = await versions.POST(
    req(`http://localhost:3000/api/agents/${agentId}/versions/2/restore`, { method: 'POST' }),
    { params: Promise.resolve({ id: agentId, version: '2' }) },
  )
  const restoreBody = await readJson(restoreRes)
  assert.strictEqual(restoreRes.status, 200, JSON.stringify(restoreBody))
  assert.strictEqual(restoreBody.workflowVersion, 6, 'restoring mints a new draft version')
  assert.ok(
    restoreBody.workflow.nodes.some((n) => n.name === 'Old Version'),
    'the draft is now the restored version',
  )
  let stored = await storedAgent(agentId)
  assert.ok(
    stored.deployedWorkflow.nodes.some((n) => n.name === 'Live Answer'),
    'restoring leaves the live copy alone until publish',
  )
  assert.strictEqual(stored.liveVersion, 5, 'restoring does not move the live version')
  const published = await patchAgent(agentId, { publish: true })
  assert.strictEqual(published.res.status, 200, JSON.stringify(published.body))
  assert.strictEqual(published.body.liveVersion, 7)
  assert.ok(
    published.body.deployedWorkflow.nodes.some((n) => n.name === 'Old Version'),
    'publishing the restored draft makes it live',
  )
  stored = await storedAgent(agentId)
  assert.strictEqual(stored.liveVersion, 7)
})

test('restore: restoring a version that does not exist is a 404', async () => {
  const agentId = await seedAgent()
  jwtFake.__setToken('tok-user-a')
  const restoreRes = await versions.POST(
    req(`http://localhost:3000/api/agents/${agentId}/versions/99/restore`, { method: 'POST' }),
    { params: Promise.resolve({ id: agentId, version: '99' }) },
  )
  assert.strictEqual(restoreRes.status, 404)
})

// ── Per-agent key scoping (coordinator amendment A2, check V2b) ───────

/** A live agent: seeded, then published, so the public gate lets a key call through. */
async function seedLiveAgent() {
  const agentId = await seedAgent({ workflowVersion: 1 })
  const published = await patchAgent(agentId, { publish: true })
  assert.strictEqual(published.res.status, 200, JSON.stringify(published.body))
  return agentId
}

/** Seed a personal API key row; an agentId makes it a per-agent key (Lane B, A-B1). */
async function seedApiKey(rawKey, agentId) {
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex')
  await dbFake.__db.collection('personal_api_keys').insertOne({
    userId: USER,
    keyHash,
    name: 'test key',
    ...(agentId ? { agentId } : {}),
    createdAt: new Date(),
  })
}

async function executeWithKey(rawKey, body) {
  const authHeader = 'Bearer ' + rawKey
  const res = await executeRoute.POST(
    req('http://localhost:3000/api/execute', {
      headers: {
        Authorization: authHeader,
        // A fresh test-only IP so these calls never share the rate-limit
        // bucket with the other execute tests in the suite.
        'x-forwarded-for': '203.0.113.77',
      },
      body,
    }),
  )
  return { res, body: await readJson(res) }
}

test('v2b: a per-agent key runs its own agent (200)', async () => {
  const agentId = await seedLiveAgent()
  llmFake.__setText(ANSWER)
  await seedApiKey('test-api-key-phase3-v2b-match', agentId)
  const { res, body } = await executeWithKey('test-api-key-phase3-v2b-match', {
    agentId,
    input: 'What is the refund window?',
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  assert.ok(String(body.output).includes('7 days'), `the run did not answer: ${JSON.stringify(body.output)}`)
})

test('v2b: a per-agent key is a 401 for any other agent', async () => {
  const agentId = await seedLiveAgent()
  const otherId = await seedLiveAgent()
  await seedApiKey('test-api-key-phase3-v2b-mismatch', agentId)
  const { res, body } = await executeWithKey('test-api-key-phase3-v2b-mismatch', {
    agentId: otherId,
    input: 'What is the refund window?',
  })
  assert.strictEqual(res.status, 401, JSON.stringify(body))
  assert.strictEqual(body.error, 'This key only works for the agent it was made for.')
})

test('v2b: a per-agent key presented without an agentId is a 401', async () => {
  const agentId = await seedLiveAgent()
  await seedApiKey('test-api-key-phase3-v2b-noagent', agentId)
  const { res, body } = await executeWithKey('test-api-key-phase3-v2b-noagent', {
    workflow: namedGraph('Guest Answer'),
    input: 'What is the refund window?',
  })
  assert.strictEqual(res.status, 401, JSON.stringify(body))
  assert.strictEqual(body.error, 'This key only works for one agent. Include that agent in the request.')
})

test('v2b: a manual key still runs any of the owner’s agents', async () => {
  const agentId = await seedLiveAgent()
  const otherId = await seedLiveAgent()
  llmFake.__setText(ANSWER)
  await seedApiKey('test-api-key-phase3-v2b-manual')
  for (const target of [agentId, otherId]) {
    const { res, body } = await executeWithKey('test-api-key-phase3-v2b-manual', {
      agentId: target,
      input: 'What is the refund window?',
    })
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.executed, true)
  }
})

test('v2b: a per-agent key stored as an ObjectId (Lane B’s real shape) is scoped the same way', async () => {
  const agentId = await seedLiveAgent()
  const otherId = await seedLiveAgent()
  llmFake.__setText(ANSWER)
  await seedApiKey('test-api-key-phase3-v2b-oid', new ObjectId(agentId))
  const matched = await executeWithKey('test-api-key-phase3-v2b-oid', {
    agentId,
    input: 'What is the refund window?',
  })
  assert.strictEqual(matched.res.status, 200, JSON.stringify(matched.body))
  assert.strictEqual(matched.body.executed, true)
  const mismatched = await executeWithKey('test-api-key-phase3-v2b-oid', {
    agentId: otherId,
    input: 'What is the refund window?',
  })
  assert.strictEqual(mismatched.res.status, 401, JSON.stringify(mismatched.body))
  assert.strictEqual(mismatched.body.error, 'This key only works for the agent it was made for.')
})
