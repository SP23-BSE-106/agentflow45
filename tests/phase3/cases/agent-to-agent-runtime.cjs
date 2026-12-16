/**
 * Agent-to-agent runtime tests (Job 3, Phase 1 — Lane A: A1/A5/A6).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - I1 guard (pure): depth 0→1→2 allowed, depth 2→3 refused, self-call
 *   refused, unknown caller enforces depth only.
 * - Legacy path (string executor + runWorkflowNode): A asks B, B's whole
 *   graph runs, B's answer becomes the state, the trace step names B
 *   and carries askedAgent {agentId, agentName, runId} matching the
 *   child workflow_runs row; empty workflowId, missing B, and a
 *   provider-dead B all fail the step honestly with B named; depth-2
 *   and self-call refusals never run B (no child row, no LLM call).
 * - Item-executor path (registry executeWorkflow node): the same guard
 *   (depth + self) enforced by defaultSubWorkflowRunner, the node
 *   result carries askedAgent the same way, and a failed B still links
 *   its child run on the failed node result.
 * - Nested depth at the level Lane A owns: a run arriving with
 *   agentCall {depth: 1} may call B; one arriving with {depth: 2} may
 *   not. Full A→B→C→D threading through runWorkflow awaits Lane B's
 *   I2 (runWorkflow threading agentCall into both paths) — the merge
 *   gate (Lane D) runs that chain end to end; see lane-a-notes.md.
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/agent-to-agent-runtime.cjs')
 * No tsconfig.json change is needed: the case file requires only
 * modules already in tests/phase3/tsconfig.json's include list
 * (agentCall.ts rides in as an import of nodeRunner / executor /
 * itemExecutor, which are all included).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { executeWorkflow } = require('@/lib/workflow/executor')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText, itemsToText } = require('@/lib/nodes/items')
const {
  checkAgentCallAllowed,
  MAX_AGENT_CALL_DEPTH,
} = require('@/lib/workflow/agentCall')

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

/** A's legacy graph: trigger → ask B → output. */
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
  // Child rows are written by runWorkflow (kind 'exec'); the item
  // executor's own parent row has no kind, so it never pollutes this
  // count — which matters in the self-call test, where parent and
  // callee share one agent id.
  return dbFake.__db
    .collection('workflow_runs')
    .find({ userId: USER, agentId: calleeId, kind: 'exec' })
    .sort({ createdAt: -1 })
    .toArray()
}

function stepByName(trace, name) {
  return trace.find((step) => step.name === name)
}

// ── I1 guard (pure) ────────────────────────────────────────────────────

test('guard: depth cap is 2; depth 0 and 1 allowed, depth 2 refused', () => {
  assert.strictEqual(MAX_AGENT_CALL_DEPTH, 2)
  assert.deepStrictEqual(checkAgentCallAllowed('agent-a', 'agent-b', 0), { ok: true })
  assert.deepStrictEqual(checkAgentCallAllowed('agent-a', 'agent-b', 1), { ok: true })
  const refused = checkAgentCallAllowed('agent-a', 'agent-b', 2)
  assert.strictEqual(refused.ok, false)
  assert.ok(refused.error.includes('past the limit of 2'), `error: ${refused.error}`)
  assert.ok(refused.error.includes('third'), `error: ${refused.error}`)
  assert.ok(refused.error.includes('agent-b'), 'the depth error names the callee')
  assert.strictEqual(checkAgentCallAllowed('agent-a', 'agent-b', 3).ok, false)
})

test('guard: self-call refused at any depth, with the frozen wording', () => {
  assert.deepStrictEqual(checkAgentCallAllowed('agent-a', 'agent-a', 0), {
    ok: false,
    error: 'An agent cannot ask itself.',
  })
  assert.strictEqual(checkAgentCallAllowed('agent-a', 'agent-a', 1).ok, false)
})

test('guard: unknown caller enforces depth only (direct graph run, no agent)', () => {
  assert.deepStrictEqual(checkAgentCallAllowed('', 'agent-b', 0), { ok: true })
  assert.strictEqual(checkAgentCallAllowed('', 'agent-b', 2).ok, false)
})

// ── Legacy path: A asks B ──────────────────────────────────────────────

test('legacy: A asks B — B runs its whole graph, answer becomes the state, step names B with run link', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setText(B_ANSWER)
  const result = await executeWorkflow(
    callerGraph(bId),
    'What is your refund policy?',
    USER,
    { agent: { _id: aId, name: 'Asking Agent' } },
  )
  assert.strictEqual(result.output, B_ANSWER, 'B’s answer must become the state')
  const step = stepByName(result.trace, 'Ask Billing Agent')
  assert.ok(step, `trace: ${result.trace.map((s) => s.name).join(', ')}`)
  assert.strictEqual(step.ok, true)
  assert.ok(step.summary.includes('Billing Agent'), `summary: ${step.summary}`)
  assert.ok(step.summary.includes(B_ANSWER), `summary must carry B’s answer: ${step.summary}`)
  assert.ok(step.askedAgent, 'the trace step must carry askedAgent')
  assert.strictEqual(step.askedAgent.agentId, bId)
  assert.strictEqual(step.askedAgent.agentName, 'Billing Agent')
  assert.ok(
    typeof step.askedAgent.runId === 'string' && step.askedAgent.runId.length > 0,
    `runId must be carried: ${JSON.stringify(step.askedAgent)}`,
  )
  // The child run row exists and is the row the step links to.
  const rows = await childRuns(bId)
  assert.strictEqual(rows.length, 1, `expected one child run row, got ${rows.length}`)
  assert.strictEqual(String(rows[0]._id), step.askedAgent.runId)
  assert.strictEqual(rows[0].status, 'success')
  assert.strictEqual(rows[0].output, B_ANSWER)
})

test('legacy: empty workflowId fails honestly, B never runs', async () => {
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: '   ' }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, false)
  assert.ok(result.error.includes('workflowId'), `error: ${result.error}`)
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call may happen for an empty workflowId')
})

test('legacy: missing B fails honestly with B named, never a fallback answer', async () => {
  const missingId = new ObjectId().toHexString()
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: missingId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, false)
  assert.ok(result.error.includes(missingId), `error must name B: ${result.error}`)
  assert.ok(result.error.includes('Agent not found'), `error: ${result.error}`)
  assert.strictEqual(result.state, 'What is your refund policy?', 'a failed step keeps the input as state — it is not served as an answer')
  assert.strictEqual((await childRuns(missingId)).length, 0, 'no run row for a missing agent')
})

test('legacy: B with no provider key returns the honest no-key result with B named', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  llmFake.__setOk(false)
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true)
  assert.ok(result.summary.includes('Billing Agent'), `summary must name B: ${result.summary}`)
  assert.ok(result.summary.includes('could not answer'), `summary: ${result.summary}`)
  // The failed step still links the child run that failed.
  assert.ok(result.askedAgent, 'a failed B run must still link its child run')
  assert.strictEqual(result.askedAgent.agentName, 'Billing Agent')
  const rows = await childRuns(bId)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(String(rows[0]._id), result.askedAgent.runId)
  assert.strictEqual(rows[0].status, 'failed')
})

test('legacy: depth-2 arrival refuses without running B', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
    agentCall: { depth: 2 },
  })
  assert.strictEqual(result.ok, false)
  assert.ok(result.error.includes('past the limit of 2'), `error: ${result.error}`)
  assert.strictEqual((await childRuns(bId)).length, 0, 'a refused call must not run B')
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused call must not call the LLM')
})

test('legacy: self-call refused by the server even with a hand-built graph', async () => {
  const aId = await seedAgent('Asking Agent', agentGraph())
  const result = await runWorkflowNode({
    node: node('x', 'Ask Myself', 'executeWorkflow', { workflowId: aId }),
    agent: { _id: aId, name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.error, 'An agent cannot ask itself.')
  assert.strictEqual((await childRuns(aId)).length, 0, 'a self-call must not run')
})

test('legacy: depth-1 arrival may still call B (A→B→C shape at Lane A level)', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  llmFake.__setText(B_ANSWER)
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
    agentCall: { depth: 1 },
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.state, B_ANSWER)
  assert.ok(result.askedAgent, 'the nested call must still carry askedAgent')
  assert.strictEqual((await childRuns(bId)).length, 1)
})

test('legacy: B with no graph answers via the honest no-documents path, not a 502', async () => {
  const bId = await seedAgent('Billing Agent', null)
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true, 'B with no graph and no documents answers honestly')
  assert.ok(result.state.length > 0, 'the no-documents message is B’s honest answer')
  assert.ok(result.askedAgent, 'the no-graph child run is still linked')
})

// ── Item-executor path: same guard, same linkage ───────────────────────

test('item: A asks B — node result carries askedAgent, output is B’s answer', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setText(B_ANSWER)
  const result = await executeWorkflowItems(
    callerGraph(bId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId, agent: { _id: aId, name: 'Asking Agent' } },
  )
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.strictEqual(itemsToText(result.output), B_ANSWER)
  const step = result.nodeResults.find((r) => r.nodeId === 'x')
  assert.ok(step, `node results: ${result.nodeResults.map((r) => r.nodeId).join(', ')}`)
  assert.strictEqual(step.ok, true)
  assert.ok(step.askedAgent, 'the item node result must carry askedAgent')
  assert.strictEqual(step.askedAgent.agentId, bId)
  assert.strictEqual(step.askedAgent.agentName, 'Billing Agent')
  assert.ok(step.askedAgent.runId.length > 0, `runId: ${JSON.stringify(step.askedAgent)}`)
  const rows = await childRuns(bId)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(String(rows[0]._id), step.askedAgent.runId)
})

test('item: depth-2 arrival refuses without running B (same guard as legacy)', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  const result = await executeWorkflowItems(
    callerGraph(bId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId, agentCall: { depth: 2 } },
  )
  assert.strictEqual(result.status, 'error')
  const step = result.nodeResults.find((r) => r.nodeId === 'x')
  assert.ok(step && !step.ok, 'the executeWorkflow node must be recorded failed')
  assert.ok((step.error ?? '').includes('past the limit of 2'), `error: ${step.error}`)
  assert.strictEqual(step.askedAgent, undefined, 'a refused call links no child run')
  assert.strictEqual((await childRuns(bId)).length, 0, 'a refused call must not run B')
  assert.strictEqual(llmFake.__calls().length, 0)
})

test('item: self-call refused (same guard as legacy)', async () => {
  const aId = await seedAgent('Asking Agent', agentGraph())
  const result = await executeWorkflowItems(
    callerGraph(aId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId },
  )
  assert.strictEqual(result.status, 'error')
  const step = result.nodeResults.find((r) => r.nodeId === 'x')
  assert.ok(step && !step.ok, 'the self-call node must be recorded failed')
  assert.strictEqual(step.error, 'An agent cannot ask itself.')
  assert.strictEqual((await childRuns(aId)).length, 0)
})

test('item: missing B fails the node honestly with B named', async () => {
  const missingId = new ObjectId().toHexString()
  const aId = await seedAgent('Asking Agent', callerGraph(missingId))
  const result = await executeWorkflowItems(
    callerGraph(missingId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId },
  )
  assert.strictEqual(result.status, 'error')
  const step = result.nodeResults.find((r) => r.nodeId === 'x')
  assert.ok(step && !step.ok, 'the missing-B node must be recorded failed')
  assert.ok((step.error ?? '').includes('Agent not found'), `error: ${step.error}`)
})

test('item: B with no provider key returns the honest no-key result with B named, child run still linked', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setOk(false)
  const result = await executeWorkflowItems(
    callerGraph(bId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId },
  )
  assert.strictEqual(result.status, 'success')
  const step = result.nodeResults.find((r) => r.nodeId === 'x')
  assert.ok(step && step.ok, 'the no-key node is recorded ok with the fallback text')
  const outputText = itemsToText(result.output)
  assert.ok(outputText.includes('Billing Agent'), `output must name B: ${outputText}`)
  assert.ok(outputText.includes('could not answer'), `output: ${outputText}`)
  assert.ok(step.askedAgent, 'a failed B run must still link its child run')
  assert.strictEqual(step.askedAgent.agentName, 'Billing Agent')
  const rows = await childRuns(bId)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(String(rows[0]._id), step.askedAgent.runId)
  assert.strictEqual(rows[0].status, 'failed')
})

test('item: depth-1 arrival may still call B', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setText(B_ANSWER)
  const result = await executeWorkflowItems(
    callerGraph(bId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId, agentCall: { depth: 1 } },
  )
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.strictEqual(itemsToText(result.output), B_ANSWER)
})

// ── End-to-end entry point ───────────────────────────────────────────

test('entry: runWorkflow routes a registry graph with executeWorkflow through the item executor', async () => {
  // D2 (B resolves its own chain; no caller key is passed) is a
  // code-level fact of both runners — neither runWorkflow call in the
  // chain receives an agentKey from the parent — and the fake LLM
  // answers regardless of keys, so no fake-DB test can prove key
  // isolation. The live proof P4 (Lane D) runs this with real keys.
  // What this test does prove: the real entry point serves an
  // ask-agent graph end to end, and the trace step records the call.
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setText(B_ANSWER)
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: aId,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true, `error: ${result.error}`)
  assert.strictEqual(result.output, B_ANSWER)
  const traceStep = (result.trace ?? []).find((s) => s.name === 'Ask Billing Agent')
  assert.ok(traceStep, `trace: ${(result.trace ?? []).map((s) => s.name).join(', ')}`)
  assert.strictEqual(traceStep.ok, true)
  // NOTE (merge, Lane B): the item-branch trace mapping in runWorkflow
  // does not yet carry askedAgent onto the trace — Lane B adds that
  // mapping at merge (I3/R4). The node result already carries it (see
  // the 'item: A asks B' test above).
})
