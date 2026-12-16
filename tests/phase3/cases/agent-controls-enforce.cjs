/**
 * Agent-controls enforcement tests (Job 6 — Lane C: S3/S5 + S4).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - The helper (pure): isAgentPaused is true ONLY for status 'paused'
 *   (active / draft / missing status / null / 'Paused' all run), and
 *   PAUSED_MESSAGE is the contract's frozen plain-words refusal.
 * - loadRunnableAgent: a paused agent is refused with 403 + the
 *   plain-words message; active, draft and status-less agents load.
 * - runWorkflow (the engine funnel — POST /api/execute and the sandbox
 *   behind it): a paused agent THROWS 'This agent is paused.' with
 *   status 403, makes no LLM call and writes no run row; active, draft
 *   and status-less agents run exactly as today (S4).
 * - Ask-agent, legacy path (string executor + runWorkflowNode): A asks
 *   paused B — the step fails honestly, names B, carries the paused
 *   message, links no child run, makes no LLM call, and serves no
 *   fallback answer.
 * - Ask-agent, item-executor path (registry executeWorkflow node): the
 *   same refusal, recorded on the failed node; and the runWorkflow
 *   entry point carries the refusal into its result error, so the
 *   asking run records it honestly.
 *
 * NOT covered here (no live server in this harness): the HTTP shape of
 * the refusals — POST /api/execute returning 403 and orchestratePost
 * returning 403 for a paused lead / second agent. Those routes are not
 * in tests/phase3/tsconfig.json's include list, so the gate lane (Lane
 * E) proves them live (contract P3).
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/agent-controls-enforce.cjs')
 * No tsconfig.json change is needed: the case file requires only
 * modules already in tests/phase3/tsconfig.json's include list
 * (runWorkflow / nodeRunner / itemExecutor are included; paused.ts
 * rides in as an import of runWorkflow, like agentCall.ts does for
 * agent-to-agent-runtime.cjs).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runWorkflow, loadRunnableAgent } = require('@/lib/workflow/runWorkflow')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')
const { PAUSED_MESSAGE, isAgentPaused } = require('@/lib/agents/paused')

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const B_ANSWER = 'Refunds are issued within 7 days of purchase.'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

/** B's graph: trigger → answer LLM → output (a whole agent, not one turn). */
function agentGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

/** A's graph: trigger → ask B → output. */
function callerGraph(calleeId) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: calleeId }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
}

async function seedAgent(name, workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name,
    prompt: `You are ${name}.`,
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId.toHexString()
}

async function childRuns(calleeId) {
  return dbFake.__db
    .collection('workflow_runs')
    .find({ userId: USER, agentId: calleeId, kind: 'exec' })
    .sort({ createdAt: -1 })
    .toArray()
}

// ── Helper (pure) ──────────────────────────────────────────────────────

test('helper: isAgentPaused is true ONLY for status "paused"', () => {
  assert.strictEqual(PAUSED_MESSAGE, 'This agent is paused.')
  assert.strictEqual(isAgentPaused({ status: 'paused' }), true)
  assert.strictEqual(isAgentPaused({ status: 'active' }), false)
  assert.strictEqual(isAgentPaused({ status: 'draft' }), false)
  assert.strictEqual(isAgentPaused({}), false, 'an old row with no status runs')
  assert.strictEqual(isAgentPaused({ status: undefined }), false)
  assert.strictEqual(isAgentPaused({ status: 'Paused' }), false, 'the check is exact, not case-insensitive')
  assert.strictEqual(isAgentPaused(null), false)
  assert.strictEqual(isAgentPaused(undefined), false)
})

// ── loadRunnableAgent ──────────────────────────────────────────────────

test('load: paused agent is refused with 403 + the plain-words message', async () => {
  const agentId = await seedAgent('Paused Agent', agentGraph(), { status: 'paused' })
  const loaded = await loadRunnableAgent(dbFake.__db, USER, agentId)
  assert.ok('error' in loaded, 'a paused agent must not load')
  assert.strictEqual(loaded.error, 'This agent is paused.')
  assert.strictEqual(loaded.status, 403)
})

test('load: active, draft and status-less agents load (S4)', async () => {
  const activeId = await seedAgent('Active Agent', agentGraph(), { status: 'active' })
  const loadedActive = await loadRunnableAgent(dbFake.__db, USER, activeId)
  assert.ok(!('error' in loadedActive), `active must load: ${JSON.stringify(loadedActive)}`)
  assert.strictEqual(loadedActive.deployed, false, 'draft graph, never deployed')

  const draftId = await seedAgent('Draft Agent', agentGraph())
  const loadedDraft = await loadRunnableAgent(dbFake.__db, USER, draftId)
  assert.ok(!('error' in loadedDraft), 'draft must load')

  const bareId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: bareId,
    userId: USER,
    name: 'Old Agent',
    prompt: 'You are Old Agent.',
    workflow: agentGraph(),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const loadedBare = await loadRunnableAgent(dbFake.__db, USER, bareId.toHexString())
  assert.ok(!('error' in loadedBare), 'a row with no status field must load')
})

// ── runWorkflow: the engine funnel (execute + sandbox) ────────────────

test('runWorkflow: paused agent throws 403, no LLM call, no run row', async () => {
  const agentId = await seedAgent('Paused Agent', agentGraph(), { status: 'paused' })
  let thrown
  try {
    await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'Hello?' })
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, 'a paused agent must throw, not run')
  assert.strictEqual(thrown.message, 'This agent is paused.')
  assert.strictEqual(thrown.status, 403)
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call may happen for a paused agent')
  assert.strictEqual((await childRuns(agentId)).length, 0, 'no run row for a paused agent')
})

test('runWorkflow: active / draft / status-less agents run as today (S4)', async () => {
  llmFake.__setText(B_ANSWER)
  const activeId = await seedAgent('Active Agent', agentGraph(), { status: 'active' })
  const active = await runWorkflow({ db: dbFake.__db, userId: USER, agentId: activeId, input: 'Hello?' })
  assert.strictEqual(active.ok, true, `active must run: ${active.error}`)
  assert.strictEqual(active.output, B_ANSWER)

  const draftId = await seedAgent('Draft Agent', agentGraph())
  const draft = await runWorkflow({ db: dbFake.__db, userId: USER, agentId: draftId, input: 'Hello?' })
  assert.strictEqual(draft.ok, true, `draft must run: ${draft.error}`)

  const bareId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: bareId,
    userId: USER,
    name: 'Old Agent',
    prompt: 'You are Old Agent.',
    workflow: agentGraph(),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const bare = await runWorkflow({ db: dbFake.__db, userId: USER, agentId: bareId.toHexString(), input: 'Hello?' })
  assert.strictEqual(bare.ok, true, `status-less must run: ${bare.error}`)
})

// ── Ask-agent, legacy path ─────────────────────────────────────────────

test('legacy ask: paused B fails the step honestly, names B, no run, no LLM call', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph(), { status: 'paused' })
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, false)
  assert.ok(result.error.includes('This agent is paused.'), `error: ${result.error}`)
  assert.ok(result.error.includes(bId), `error must name B: ${result.error}`)
  assert.strictEqual(result.state, 'What is your refund policy?', 'a failed step keeps the input as state — it is not served as an answer')
  assert.strictEqual(result.askedAgent, undefined, 'a refused call links no child run')
  assert.strictEqual((await childRuns(bId)).length, 0, 'a refused call must not run B')
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused call must not call the LLM')
})

test('legacy ask: active B still answers (S4 on the ask path)', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph(), { status: 'active' })
  llmFake.__setText(B_ANSWER)
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true, `error: ${result.error}`)
  assert.strictEqual(result.state, B_ANSWER)
  assert.strictEqual((await childRuns(bId)).length, 1)
})

// ── Ask-agent, item-executor path ──────────────────────────────────────

test('item ask: paused B fails the node honestly, no run, no LLM call', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph(), { status: 'paused' })
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  const result = await executeWorkflowItems(
    callerGraph(bId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId },
  )
  assert.strictEqual(result.status, 'error')
  const step = result.nodeResults.find((r) => r.nodeId === 'x')
  assert.ok(step && !step.ok, 'the executeWorkflow node must be recorded failed')
  assert.ok((step.error ?? '').includes('This agent is paused.'), `error: ${step.error}`)
  assert.strictEqual(step.askedAgent, undefined, 'a refused call links no child run')
  assert.strictEqual((await childRuns(bId)).length, 0, 'a refused call must not run B')
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused call must not call the LLM')
})

test('entry: runWorkflow routes A→paused-B and records the refusal honestly', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph(), { status: 'paused' })
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: aId,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, false, 'the asking run must fail, not answer')
  assert.ok((result.error ?? '').includes('This agent is paused.'), `error: ${result.error}`)
  assert.ok((result.error ?? '').includes('Ask Billing Agent'), `error must name the step: ${result.error}`)
  const traceStep = (result.trace ?? []).find((s) => s.name === 'Ask Billing Agent')
  assert.ok(traceStep, `trace: ${(result.trace ?? []).map((s) => s.name).join(', ')}`)
  assert.strictEqual(traceStep.ok, false)
  assert.strictEqual((await childRuns(bId)).length, 0, 'a refused call must not run B')
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused call must not call the LLM')
})
