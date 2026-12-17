/**
 * Connected agents — Zohaib's exact specification (2026-12-17), seeded
 * proof with stubbed AI (fake DB / LLM / embeddings, phase-3 harness):
 *
 * 1. First agent (Alkarm Helper) is independent, connected to nobody,
 *    with its own Alkarm document.
 * 2. Second agent (Zebra Helper) is created separately, with its own
 *    different (Zebra) document and an "Ask another agent" step that
 *    calls the first agent.
 * 3. User asks the second (deployed) agent something not in its own
 *    documents → it does NOT just say "I don't have this information":
 *    it calls the first agent with the user's real question, the first
 *    agent answers from ITS documents only, and the second generates
 *    ONE complete final answer.
 * 4. Owner/sandbox trace shows the call by agent names (Zebra Helper
 *    asked Alkarm Helper, the question, the response); the deployment
 *    payload is clean — no sources, no asked-agent topology.
 * 5. If the first agent also lacks it: one honest complete answer
 *    saying neither has it, nothing fabricated.
 * Plus: own-documents question answered by B itself (ask step
 * skipped, A never called), trigger → ask → answer shape, and
 * rag → ask → answer shape.
 *
 * The stubbed model answers by inspecting the real system/prompt each
 * node sent (llmFake.__setResponder), so the assertions prove what
 * each agent was actually asked and shown — including that A's prompt
 * carries only A's file and B's merge prompt carries the original
 * question plus A's answer.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, req, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const executeRoute = require('@/app/api/execute/handler')
require('@/lib/nodes/index')
const { listNodeTypes, getNodeType } = require('@/lib/nodes/registry')

const USER = jwtFake.USER_A_ID
const CRITIC_OK = JSON.stringify({
  accuracy: 1, relevance: 1, completeness: 1, groundedness: 1, feedback: [],
})
const HONEST_REFUSAL =
  "I'm sorry, but I couldn't find sufficient information about this in the available AgentFlow documentation. I don't want to provide you with incorrect information."
const ALKARM_QUESTION = 'What warranty do Alkarm solar panels come with?'
const ZEBRA_QUESTION = 'How does Zebra Logistics ship freight?'
const NEITHER_QUESTION = 'What is the refund window for helicopter rentals?'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}
function edge(id, source, target) {
  return { id, source, target }
}

async function seedDoc(name, text, basisIndex) {
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId, userId: USER, name, preview: text.slice(0, 200), createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: docId.toHexString(), text, chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(basisIndex),
  })
  return docId.toHexString()
}

async function seedAgent(name, documentIds, workflow) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId, userId: USER, name, prompt: `You are ${name}.`,
    status: 'active', documentIds, deployedDocumentIds: documentIds,
    workflow, deployedWorkflow: workflow,
    createdAt: new Date(), updatedAt: new Date(),
  })
  return agentId.toHexString()
}

/** A: independent, own Alkarm doc only. B: own Zebra doc + ask step to A. */
async function seedConnectedPair(bShape = 'rag-llm-ask-llm') {
  const alkarmDoc = await seedDoc(
    'Alkarm Profile',
    'Alkarm sells solar panels in Lahore with a 25 year warranty.',
    0,
  )
  const zebraDoc = await seedDoc(
    'Zebra Handbook',
    'Zebra Logistics ships freight by rail with zebra-striped trucks.',
    1,
  )
  const aGraph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Search My Files', 'rag', { documentIds: [alkarmDoc] }),
      node('l', 'Answer', 'llm', { role: 'answer' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
  const aId = await seedAgent('Alkarm Helper', [alkarmDoc], aGraph)
  const askNode = node('x', 'Ask Alkarm Helper', 'executeWorkflow', { workflowId: aId })
  const bGraphs = {
    // B tries its own documents, drafts an answer, then asks A, then
    // merges into one complete final answer.
    'rag-llm-ask-llm': {
      nodes: [
        node('t', 'Start', 'trigger'),
        node('r', 'Search My Files', 'rag', { documentIds: [zebraDoc] }),
        node('l1', 'Answer From My Files', 'llm', { role: 'answer' }),
        askNode,
        node('l2', 'Write Final Answer', 'llm', { role: 'answer' }),
        node('o', 'Return Answer', 'output'),
      ],
      edges: [
        edge('e1', 't', 'r'), edge('e2', 'r', 'l1'), edge('e3', 'l1', 'x'),
        edge('e4', 'x', 'l2'), edge('e5', 'l2', 'o'),
      ],
    },
    // B searches its files, asks A, then writes the final answer.
    'rag-ask-llm': {
      nodes: [
        node('t', 'Start', 'trigger'),
        node('r', 'Search My Files', 'rag', { documentIds: [zebraDoc] }),
        askNode,
        node('l2', 'Write Final Answer', 'llm', { role: 'answer' }),
        node('o', 'Return Answer', 'output'),
      ],
      edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'x'), edge('e3', 'x', 'l2'), edge('e4', 'l2', 'o')],
    },
    // No own file search: trigger → ask → answer.
    'ask-llm': {
      nodes: [
        node('t', 'Start', 'trigger'),
        askNode,
        node('l2', 'Write Final Answer', 'llm', { role: 'answer' }),
        node('o', 'Return Answer', 'output'),
      ],
      edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'l2'), edge('e3', 'l2', 'o')],
    },
  }
  const bId = await seedAgent('Zebra Helper', [zebraDoc], bGraphs[bShape])
  return { alkarmDoc, zebraDoc, aId, bId }
}

/**
 * Stubbed model: answers from what each node actually sent it.
 * - critic → passing verdict
 * - merge step (system names the connected agent + ONE complete
 *   final answer) → one complete merged answer, no citation
 * - neither-has-it merge → honest neither answer
 * - A grounded on Alkarm chunk → cited Alkarm answer
 * - B grounded on Zebra chunk → cited Zebra answer
 * - refusal-instructed answer step → the exact honest refusal
 */
function installResponder() {
  llmFake.__setResponder((call) => {
    const system = String(call.system ?? '')
    const prompt = String(call.prompt ?? '')
    if (llmFake.isCriticCall(call)) return CRITIC_OK
    if (system.includes('does not have this information either')) {
      return "I don't have information about that in my documents, and the connected agent I asked doesn't have it either. If you can share more detail, or add a document that covers it, I can answer from that."
    }
    if (system.includes('ONE complete final answer')) {
      return 'Alkarm sells solar panels in Lahore, and they come with a 25 year warranty.'
    }
    if (prompt.includes('Alkarm sells solar panels')) {
      return 'Alkarm sells solar panels in Lahore with a 25 year warranty. Source: Alkarm Profile'
    }
    if (prompt.includes('zebra-striped')) {
      return 'Zebra Logistics ships freight by rail with zebra-striped trucks. Source: Zebra Handbook'
    }
    if (system.includes('Reply with this exact message')) return HONEST_REFUSAL
    return 'Stubbed answer with no retrieved context.'
  })
}

function nonCriticCalls() {
  return llmFake.__calls().filter((c) => !llmFake.isCriticCall(c))
}

test('agent-call spec: B asks A the user question and merges one complete answer', async () => {
  const { aId, bId } = await seedConnectedPair()
  installResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: ALKARM_QUESTION,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  // ONE complete final answer — not B's refusal, not refusal+fragment.
  assert.strictEqual(
    result.output,
    'Alkarm sells solar panels in Lahore, and they come with a 25 year warranty.',
  )
  assert.ok(!result.output.includes("couldn't find"), 'final answer must not be the refusal')
  assert.ok(!result.output.includes('Source:'), 'merged answer carries no citation fragment')

  // Trace: B called A by name, with the exact question and response.
  const askStep = (result.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.ok(askStep, `no ask step in trace: ${JSON.stringify(result.trace)}`)
  assert.strictEqual(askStep.ok, true)
  assert.strictEqual(askStep.askedAgent.agentId, aId)
  assert.strictEqual(askStep.askedAgent.agentName, 'Alkarm Helper')
  assert.strictEqual(askStep.askedAgent.question, ALKARM_QUESTION)
  assert.ok(
    askStep.summary.includes('Zebra Helper asked Alkarm Helper'),
    `summary names caller and callee: ${askStep.summary}`,
  )
  assert.ok(askStep.summary.includes(ALKARM_QUESTION), 'summary shows the question asked')
  assert.ok(askStep.summary.includes('25 year warranty'), 'summary shows A response')

  // Child run: A ran as a whole agent, linked to B's run, asked the
  // user's real question (not B's refusal text).
  const child = await dbFake.__db.collection('workflow_runs')
    .findOne({ _id: new ObjectId(askStep.askedAgent.runId) })
  assert.ok(child, 'child run row missing')
  assert.strictEqual(String(child.agentId), aId)
  assert.strictEqual(child.parentRunId, result.runId)
  assert.strictEqual(child.input, ALKARM_QUESTION)

  // A answered from ITS selected files only; B merge saw question + A answer.
  const calls = nonCriticCalls()
  const aCall = calls.find((c) => String(c.prompt).includes('Alkarm sells solar panels'))
  assert.ok(aCall, 'A llm call missing')
  assert.ok(!String(aCall.prompt).includes('zebra-striped'), 'A prompt leaked B file')
  assert.ok(!String(aCall.system).includes('Zebra Handbook'), 'A system leaked B file name')
  const mergeCall = calls.find((c) => String(c.system).includes('ONE complete final answer'))
  assert.ok(mergeCall, 'merge llm call missing')
  assert.ok(String(mergeCall.prompt).includes(ALKARM_QUESTION), 'merge prompt has original question')
  assert.ok(String(mergeCall.prompt).includes('25 year warranty'), 'merge prompt has A answer')
  // B's own first answer step really did refuse first (own docs miss) —
  // the call happened because of that, and the refusal did not survive.
  assert.ok(
    calls.some((c) => String(c.system).includes('Reply with this exact message')),
    'B own-documents step was refusal-instructed on the miss',
  )
})

test('agent-call spec: deployment payload clean, sandbox trace names the call', async () => {
  const { bId } = await seedConnectedPair()
  installResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  jwtFake.__setToken('tok-user-a')
  const call = async (body) => {
    const res = await executeRoute.POST(
      req('http://localhost:3000/api/execute', {
        headers: { 'x-forwarded-for': '203.0.113.201' },
        body,
      }),
    )
    const text = await res.text()
    return { status: res.status, text, body: JSON.parse(text) }
  }
  const deployed = await call({ agentId: bId, input: ALKARM_QUESTION })
  assert.strictEqual(deployed.status, 200, deployed.text)
  assert.strictEqual(
    deployed.body.output,
    'Alkarm sells solar panels in Lahore, and they come with a 25 year warranty.',
  )
  for (const marker of ['Source:', 'Alkarm Profile', 'Zebra Handbook', '"sources"', '"askedAgent"', '"grounded"', 'chunk']) {
    assert.ok(!deployed.text.includes(marker), `deployment payload leaked ${marker}: ${deployed.text}`)
  }
  const sandbox = await call({ agentId: bId, input: ALKARM_QUESTION, test: true })
  assert.strictEqual(sandbox.status, 200, sandbox.text)
  const askStep = (sandbox.body.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.ok(askStep, 'sandbox trace has no ask step')
  assert.strictEqual(askStep.askedAgent.agentName, 'Alkarm Helper')
  assert.strictEqual(askStep.askedAgent.question, ALKARM_QUESTION)
  assert.ok(askStep.summary.includes('Zebra Helper asked Alkarm Helper'), askStep.summary)
})

test('agent-call spec: neither agent has it — honest complete answer, no fabrication', async () => {
  const { bId } = await seedConnectedPair()
  installResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(2))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: NEITHER_QUESTION,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.ok(
    /don't have information about that/.test(result.output) &&
      /connected agent I asked doesn't have it either/.test(result.output),
    `honest neither answer: ${result.output}`,
  )
  assert.ok(!result.output.includes('25 year'), 'fabricated Alkarm fact')
  assert.ok(!result.output.includes('zebra'), 'fabricated Zebra fact')
  const askStep = (result.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.ok(askStep && askStep.ok, 'A was still asked before the honest answer')
  assert.strictEqual(askStep.askedAgent.question, NEITHER_QUESTION)
})

test('agent-call spec: own-documents question answered by B itself, A not called', async () => {
  const { aId, bId } = await seedConnectedPair()
  installResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(1))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: ZEBRA_QUESTION,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.ok(result.output.includes('zebra-striped'), `own answer: ${result.output}`)
  const askStep = (result.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.ok(askStep, 'ask step missing from trace')
  assert.strictEqual(askStep.status, 'skipped', `ask step should skip: ${JSON.stringify(askStep)}`)
  assert.ok(!askStep.askedAgent, 'skipped ask step must not claim a call')
  const childRuns = await dbFake.__db.collection('workflow_runs')
    .find({ agentId: aId }).toArray()
  assert.strictEqual(childRuns.length, 0, 'A must not run when B documents cover it')
})

test('agent-call spec: trigger to ask to answer shape works', async () => {
  const { bId } = await seedConnectedPair('ask-llm')
  installResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: ALKARM_QUESTION,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.strictEqual(
    result.output,
    'Alkarm sells solar panels in Lahore, and they come with a 25 year warranty.',
  )
  const askStep = (result.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.strictEqual(askStep.askedAgent.question, ALKARM_QUESTION)
})

test('agent-call spec: rag to ask to answer shape works (rag miss passes through)', async () => {
  const { bId } = await seedConnectedPair('rag-ask-llm')
  installResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: ALKARM_QUESTION,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.strictEqual(
    result.output,
    'Alkarm sells solar panels in Lahore, and they come with a 25 year warranty.',
  )
})

test('agent-call spec: palette has one properly named ask step, picker excludes self', () => {
  const palette = listNodeTypes()
  const askSteps = palette.filter((d) => d.displayName === 'Ask another agent')
  assert.strictEqual(askSteps.length, 1, `palette ask steps: ${askSteps.map((d) => d.name)}`)
  assert.strictEqual(askSteps[0].name, 'executeWorkflow')
  assert.ok(
    !palette.some((d) => /teammate|execute workflow|run another flow/i.test(d.displayName)),
    'palette still carries team/workflow labelling',
  )
  assert.ok(!palette.some((d) => d.group.includes('team')), 'palette still has a team group')
  const props = Object.fromEntries(askSteps[0].properties.map((p) => [p.name, p]))
  assert.strictEqual(props.workflowId.displayName, 'Agent to ask')
  assert.ok(props.question, 'question property missing')
  assert.ok(props.alwaysAsk, 'alwaysAsk property missing')
  // The retired ask spelling still resolves for saved graphs, hidden.
  assert.strictEqual(getNodeType('ask').hidden, true)
  const builder = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'src', 'app', 'workflow-builder', 'page.tsx'),
    'utf8',
  )
  assert.ok(builder.includes('heading: "Connected agents"'), 'builder group heading missing')
  assert.ok(!builder.includes('heading: "Team"'), 'builder still has a Team group')
  assert.ok(
    builder.includes('a._id !== agentId'),
    'agent picker must exclude the current agent (no self-call)',
  )
})

test('agent-call spec: self-call and other-user callee are refused honestly', async () => {
  const { bId } = await seedConnectedPair()
  installResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  // Self-call: point B's ask step at B itself.
  const bRow = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(bId) })
  const selfGraph = JSON.parse(JSON.stringify(bRow.workflow))
  selfGraph.nodes.find((n) => n.type === 'executeWorkflow').config.workflowId = bId
  await dbFake.__db.collection('agents').updateOne(
    { _id: new ObjectId(bId) },
    { $set: { workflow: selfGraph, deployedWorkflow: selfGraph } },
  )
  const selfResult = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: ALKARM_QUESTION,
  })
  assert.strictEqual(selfResult.ok, false, JSON.stringify(selfResult).slice(0, 500))
  assert.ok(
    JSON.stringify(selfResult).includes('cannot ask itself'),
    `self-call refusal: ${JSON.stringify(selfResult).slice(0, 500)}`,
  )

  // Other-user callee: an agent belonging to someone else is never
  // run and its name/answer never leak into B's result.
  const otherId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: otherId, userId: jwtFake.USER_B_ID, name: 'Secret Other Agent',
    prompt: 'You are Secret Other Agent.', status: 'active',
    documentIds: [], workflow: bRow.workflow, deployedWorkflow: bRow.workflow,
    createdAt: new Date(), updatedAt: new Date(),
  })
  const otherGraph = JSON.parse(JSON.stringify(bRow.workflow))
  otherGraph.nodes.find((n) => n.type === 'executeWorkflow').config.workflowId =
    otherId.toHexString()
  await dbFake.__db.collection('agents').updateOne(
    { _id: new ObjectId(bId) },
    { $set: { workflow: otherGraph, deployedWorkflow: otherGraph } },
  )
  const otherResult = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: ALKARM_QUESTION,
  })
  assert.strictEqual(otherResult.ok, false, JSON.stringify(otherResult).slice(0, 500))
  assert.ok(
    !JSON.stringify(otherResult).includes('Secret Other Agent'),
    'other-user agent name leaked',
  )
})

test('historical team/chat/supervisor runs: analytics and run history stay honest after removal', async () => {
  const analytics = require('@/app/api/analytics/handler')
  const agentId = new ObjectId().toHexString()
  for (const mode of ['team', 'chat', 'supervisor']) {
    await dbFake.__db.collection('workflow_runs').insertOne({
      userId: USER, kind: 'exec', agentId, agentName: 'Old Helper', mode,
      status: 'success', input: 'old task', output: 'old answer',
      durationMs: 100, steps: [{ nodeId: 'x', name: 'Old step', type: mode, status: 'ok', summary: 'done' }],
      createdAt: new Date(),
    })
  }
  // One historical row with no recorded agent name at all.
  await dbFake.__db.collection('workflow_runs').insertOne({
    userId: USER, kind: 'exec', agentId: new ObjectId().toHexString(), mode: 'team',
    status: 'failed', input: 'old', output: '', durationMs: 50, steps: [], createdAt: new Date(),
  })
  jwtFake.__setToken('tok-user-a')
  const res = await analytics.GET(req('http://localhost:3000/api/analytics', { method: 'GET' }))
  assert.strictEqual(res.status, 200)
  const body = JSON.parse(await res.text())
  assert.strictEqual(body.totals.total, 4)
  const old = body.byAgent.find((a) => a.agentName === 'Old Helper')
  assert.ok(old, `historical runs group under their agent name: ${JSON.stringify(body.byAgent)}`)
  assert.strictEqual(old.total, 3)
  assert.ok(body.byAgent.some((a) => a.agentName === null),
    'unnamed historical run stays honestly unnamed, never invented')
})

test('round11: combine refusal never overrides consulted agent facts', async () => {
  const { bId } = await seedConnectedPair()
  // Merge step misbehaves exactly as live: refuses from own documents
  // even though A answered with facts.
  llmFake.__setResponder((call) => {
    const system = String(call.system ?? '')
    const prompt = String(call.prompt ?? '')
    if (llmFake.isCriticCall(call)) return CRITIC_OK
    if (system.includes('ONE complete final answer')) {
      return 'I do not know the warranty for Alkarm solar panels. Source: Zebra Handbook'
    }
    if (prompt.includes('Alkarm sells solar panels')) {
      return 'Alkarm sells solar panels in Lahore with a 25 year warranty. Source: Alkarm Profile'
    }
    if (system.includes('Reply with this exact message')) return HONEST_REFUSAL
    return 'Stubbed answer.'
  })
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId, input: ALKARM_QUESTION,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 600))
  assert.ok(result.output.includes('25 year warranty'),
    `final answer must carry consulted facts, got: ${result.output}`)
  assert.ok(!/do not know/i.test(result.output), `refusal survived: ${result.output}`)
})

test('round11: classifier provider failure still searches documents', async () => {
  const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
  llmFake.__setOk(false)
  try {
    const runContext = {}
    const result = await runWorkflowNode({
      node: node('c', 'Classify Intent', 'llm', { role: 'classify' }),
      userId: USER,
      input: 'What fabric and price are listed for the Meadow Print Lawn 3-Piece?',
      originalInput: 'What fabric and price are listed for the Meadow Print Lawn 3-Piece?',
      runContext,
    })
    assert.strictEqual(result.ok, true, 'classify failure must not fail the run')
    assert.ok(result.state.startsWith('CATEGORY: '),
      `route condition needs classifier lines, got: ${result.state}`)
    assert.strictEqual(runContext.classification.kbNeeded, true,
      'documents must still be searched after classifier failure')
    assert.ok(/classified by keywords/.test(result.summary), result.summary)
  } finally {
    llmFake.__setOk(true)
  }
})

test('round11: role-line name wins, workflow phrase never names the agent', () => {
  const { extractExplicitName, isGenericAgentName } = require('@/lib/workflow/persona')
  const { agentNameFromPrompt } = require('@/lib/agentName')
  const { isNoInformationAnswer } = require('@/lib/workflow/agentCall')
  const prompt =
    'You are the Alkaram Shopping Customer Care Agent. Help customers. ' +
    'A result from the Alkaram Product Knowledge Agent, which is called by this workflow.'
  assert.strictEqual(extractExplicitName(prompt), 'Alkaram Shopping Customer Care Agent')
  assert.strictEqual(agentNameFromPrompt(prompt), 'Alkaram Shopping Customer Care Agent')
  assert.strictEqual(extractExplicitName('An agent which is called by this workflow.'), null)
  assert.strictEqual(isGenericAgentName('Workflow Agent'), true)
  assert.strictEqual(
    isNoInformationAnswer('I do not know the fabric and price listed for the Meadow Print Lawn 3-Piece.'),
    true,
  )
})

test('round11: generation repair wires ask step into a combine step', () => {
  const { repairGeneratedWorkflow } = require('@/lib/workflow/generate')
  const graph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Consult Product Agent', 'executeWorkflow', { workflowName: 'Product Agent' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
  const { workflow, repairs } = repairGeneratedWorkflow(graph, 'Ask the product agent and combine.')
  const combine = workflow.nodes.find((n) => n.name === 'Combine Answers')
  assert.ok(combine, `combine step inserted: ${JSON.stringify(workflow.nodes.map((n) => n.name))}`)
  assert.ok(workflow.edges.some((e) => e.source === 'x' && e.target === combine.id))
  assert.ok(workflow.edges.some((e) => e.source === combine.id && e.target === 'o'))
  assert.ok(repairs.some((r) => /combine step/.test(r)), repairs.join('; '))
})

test('round11 invariants: every generated shape repairs to a sound graph', () => {
  const { repairGeneratedWorkflow } = require('@/lib/workflow/generate')
  const { checkGraphInvariants, repairAskWiring } = require('@/lib/workflow/graphInvariants')
  const { agentNameFromPrompt } = require('@/lib/agentName')
  const { isGenericAgentName } = require('@/lib/workflow/persona')
  const shapes = {
    support: {
      prompt: 'You are the Shop Support Agent. Answer customer questions from the help documents, called by this workflow.',
      graph: { nodes: [node('t','Start','trigger'), node('r','Search Docs','rag',{documentIds:[]}), node('l','Answer','llm',{role:'answer'}), node('o','Return','output'), node('z','Orphan','llm',{})],
        edges: [edge('e1','t','r'), edge('e2','r','l'), edge('e3','l','o')] },
    },
    research: {
      prompt: 'Build a market research agent that compares options and drafts a report.',
      graph: { nodes: [node('t','Start','trigger'), node('l1','Compare','llm',{}), node('l2','Draft Report','llm',{}), node('o','Return','output')],
        edges: [edge('e1','t','l1'), edge('e2','l1','l2'), edge('e3','l2','o')] },
    },
    email: {
      prompt: 'Make an email triage agent that summarises and sorts by urgency.',
      graph: { nodes: [node('t','Start','trigger'), node('l1','Summarise','llm',{}), node('o','Return','output'), node('z','Dead','llm',{})],
        edges: [edge('e1','t','l1'), edge('e2','l1','o'), edge('e3','t','z')] },
    },
    combined: {
      prompt: 'You are the Care Agent. Consult the product agent, which is called by this workflow, and combine both answers.',
      graph: { nodes: [node('t','Start','trigger'), node('r','Search Docs','rag',{documentIds:[]}), node('x','Consult','executeWorkflow',{workflowName:'Product Agent'}), node('o','Return','output')],
        edges: [edge('e1','t','r'), edge('e2','r','x'), edge('e3','x','o')] },
    },
    chat: {
      prompt: 'A friendly chat assistant for visitors.',
      graph: { nodes: [node('t','Start','trigger'), node('l','Reply','llm',{}), node('o','Return','output')],
        edges: [edge('e1','t','l'), edge('e2','l','o')] },
    },
  }
  for (const [shape, { prompt, graph }] of Object.entries(shapes)) {
    const { workflow } = repairGeneratedWorkflow(graph, prompt, [])
    const issues = checkGraphInvariants(workflow)
    assert.deepStrictEqual(issues, [], `${shape} invariants after repair: ${issues.join('; ')}`)
    const name = agentNameFromPrompt(prompt)
    assert.ok(!isGenericAgentName(name), `${shape} proper name: ${name}`)
    assert.ok(!/workflow|automation/i.test(name), `${shape} name has no workflow word: ${name}`)
    assert.ok(!/\(\d+\)$/.test(name), `${shape} name has no junk suffix: ${name}`)
  }
  // Save-time repair alone also fixes a hand-built ask-to-output graph.
  const saved = repairAskWiring(shapes.combined.graph)
  assert.strictEqual(saved.repaired, true)
  assert.deepStrictEqual(checkGraphInvariants(saved.workflow), [])
})

/**
 * Round 12 (2026-12-17 live retest): Zohaib's EXACT saved graph shape
 * (read from DB: greet→suggest→classify→route→rag→l1 draft (no role)
 * →executeWorkflow alwaysAsk→l2 role=answer combine→output) with the
 * EXACT live texts. Consult answered "fabric is cotton lawn, price
 * not provided" but final said "I do not have access to that
 * information" — v11 guard missed that refusal phrasing. Policy run:
 * consult had nothing, final dropped the own-doc "returns within 15
 * days" fact.
 */
async function seedAlkaramExactPair() {
  const catalogDoc = await seedDoc(
    'Alkaram_Product_Catalog_3_b6nz.pdf',
    'Meadow Print Lawn 3-Piece: printed cotton lawn shirt, dyed cotton trouser, chiffon dupatta. Sizes S M L XL.',
    0,
  )
  const helpDoc = await seedDoc(
    'Alkaram_Customer_Help_Guide_4_navf.pdf',
    'Returns are allowed within 15 days. Refunds go to the original payment method.',
    0,
  )
  const supportHead = [
    node('t', 'Receive Query', 'trigger'),
    node('greet', 'Greet', 'llm', { role: 'greet', systemPrompt: 'Greet the user warmly.' }),
    node('suggest', 'Suggest Questions', 'llm', { role: 'suggest', systemPrompt: 'Generate suggested questions.' }),
    node('classify', 'Classify Intent', 'llm', { role: 'classify', systemPrompt: 'Classify. Reply CATEGORY: <x> KB_NEEDED: yes QUERY: <q>' }),
    node('route', 'Route', 'condition', { condition: { field: 'state', operator: 'contains', value: 'CATEGORY: ' }, route: 'A' }),
  ]
  const headEdges = [
    edge('h1', 't', 'greet'), edge('h2', 'greet', 'suggest'),
    edge('h3', 'suggest', 'classify'), edge('h4', 'classify', 'route'),
  ]
  const aGraph = {
    nodes: [
      ...supportHead,
      node('r', 'Retrieve Product Catalog', 'rag', { documentIds: [catalogDoc], documentId: catalogDoc }),
      node('l', 'Extract Product Facts', 'llm', { role: 'answer', systemPrompt: 'Extract product facts strictly from documents, citing sources as Source: <document name>.' }),
      node('o', 'Return Structured Facts', 'output'),
    ],
    edges: [...headEdges, edge('a1', 'route', 'r'), edge('a2', 'route', 'l'), edge('a3', 'r', 'l'), edge('a4', 'l', 'o')],
  }
  const aId = await seedAgent('Alkaram Product Knowledge Agent', [catalogDoc], aGraph)
  const bGraph = {
    nodes: [
      ...supportHead,
      node('r', 'Search Customer Care Docs', 'rag', { documentIds: [helpDoc], documentId: helpDoc }),
      node('l1', 'Answer From Documents', 'llm', { systemPrompt: 'Draft initial policy response from retrieved documents, citing sources. Max 20 words.' }),
      node('ex', 'Consult Product Agent', 'executeWorkflow', { workflowId: aId, question: '', alwaysAsk: true }),
      node('l2', 'Combine Sources', 'llm', { role: 'answer', systemPrompt: 'Combine document policy facts and product agent facts into a final response. Max 20 words.' }),
      node('o', 'Return Care Answer', 'output'),
    ],
    edges: [...headEdges, edge('b1', 'route', 'r'), edge('b2', 'r', 'l1'), edge('b3', 'l1', 'ex'), edge('b4', 'ex', 'l2'), edge('b5', 'l2', 'o')],
  }
  const bId = await seedAgent('Alkaram Shopping Customer Care Agent', [helpDoc], bGraph)
  return { aId, bId }
}

function installAlkaramLiveResponder() {
  llmFake.__setResponder((call) => {
    const system = String(call.system ?? '')
    const prompt = String(call.prompt ?? '')
    if (llmFake.isCriticCall(call)) return CRITIC_OK
    if (system.includes('Classify') && system.includes('CATEGORY:')) {
      return 'CATEGORY: general product questions\nKB_NEEDED: yes\nQUERY: Meadow Print Lawn 3-Piece fabric price'
    }
    // Combine step misbehaves exactly as live.
    if (system.includes('ONE complete final answer')) {
      if (prompt.includes('return or exchange') || prompt.includes('Returns are allowed')) {
        return 'Refunds are usually paid to the original payment method. Source: Alkaram_Customer_Help_Guide_4_navf.pdf'
      }
      return 'I do not have access to that information. Source: Alkaram_Customer_Help_Guide_4_navf.pdf'
    }
    // Product agent extract step: exact live consult answer / refusal on policy.
    if (prompt.includes('Meadow Print Lawn 3-Piece: printed cotton lawn')) {
      if (prompt.includes('return or exchange')) return HONEST_REFUSAL
      return 'The fabric listed for the Meadow Print Lawn 3-Piece is cotton lawn, while the price is not provided in the catalog. Source: Alkaram_Product_Catalog_3_b6nz.pdf'
    }
    // Customer care draft step from help guide.
    if (prompt.includes('Returns are allowed within 15 days')) {
      if (prompt.includes('fabric and price')) {
        return 'I do not have access to that information. Source: Alkaram_Customer_Help_Guide_4_navf.pdf'
      }
      return 'Returns are allowed within 15 days, and refunds go to the original payment method. Source: Alkaram_Customer_Help_Guide_4_navf.pdf'
    }
    if (system.includes('Reply with this exact message')) return HONEST_REFUSAL
    return 'Stubbed answer.'
  })
}

test('round12 exact graph: consult facts survive "do not have access" final refusal', async () => {
  const { bId } = await seedAlkaramExactPair()
  installAlkaramLiveResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'What fabric and price are listed for the Meadow Print Lawn 3-Piece?',
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.ok(result.output.includes('cotton lawn'),
    `final must carry consult fabric fact, got: ${result.output}`)
  assert.ok(!/do not have access/i.test(result.output), `refusal survived: ${result.output}`)
  const askStep = (result.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.ok(askStep && askStep.ok, 'consult step ran')
  assert.strictEqual(askStep.askedAgent.agentName, 'Alkaram Product Knowledge Agent')
})

test('round12 exact graph: policy answer keeps own-doc facts when consult has nothing', async () => {
  const { bId } = await seedAlkaramExactPair()
  installAlkaramLiveResponder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'Can I return or exchange items, and how is my refund paid?',
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.ok(result.output.includes('15 days'),
    `final must keep own-doc returns fact, got: ${result.output}`)
  assert.ok(/original payment method/i.test(result.output),
    `final must keep refund fact, got: ${result.output}`)
  assert.ok(!/search did not return|Retrieve Product Catalog.*failed/i.test(JSON.stringify(result.warnings ?? [])),
    `child internal failure leaked as warning: ${JSON.stringify(result.warnings)}`)
})

test('round12: refusal variants recognised, substantive consult answer is not a refusal', () => {
  const { isNoInformationAnswer } = require('@/lib/workflow/agentCall')
  for (const refusal of [
    'I do not have access to that information. Source: Alkaram_Customer_Help_Guide_4_navf.pdf',
    "I don't have access to that information.",
    'I have no access to that information.',
    'That information is not available to me.',
    'I am unable to provide that information.',
    "I can't access that information.",
    'I cannot access the product catalog.',
    'That is not in my knowledge base.',
    'I do not have that detail available.',
  ]) {
    assert.strictEqual(isNoInformationAnswer(refusal), true, `refusal missed: ${refusal}`)
  }
  // Substantive answer with one missing fact is NOT a refusal.
  assert.strictEqual(
    isNoInformationAnswer('The fabric listed for the Meadow Print Lawn 3-Piece is cotton lawn, while the price is not provided in the catalog. Source: catalog.pdf'),
    false,
  )
  assert.strictEqual(
    isNoInformationAnswer('Returns are allowed within 15 days, and refunds go to the original payment method.'),
    false,
  )
})

/**
 * Round 13 (2026-12-17 live retest): product answer passes but combine
 * flags the consulted agent's catalog citation as invented; policy
 * answer still drops "returns within 15 days" because the own draft
 * itself was incomplete; child no-results failure leaks into Notes;
 * consult runs (generic apology) on a pure policy question.
 */
function installRound13Responder() {
  llmFake.__setResponder((call) => {
    const system = String(call.system ?? '')
    const prompt = String(call.prompt ?? '')
    if (llmFake.isCriticCall(call)) return CRITIC_OK
    if (system.includes('Classify') && system.includes('CATEGORY:')) {
      return 'CATEGORY: general\\nKB_NEEDED: yes\\nQUERY: return exchange refund fabric price'
    }
    if (system.includes('ONE complete final answer')) {
      if (prompt.includes('return or exchange') && !prompt.includes('cotton lawn')) {
        return 'Refunds are usually paid to the original payment method after approval. Source: Alkaram_Customer_Help_Guide_4_navf.pdf'
      }
      return 'The Meadow Print Lawn 3-Piece fabric is cotton lawn, while the price is not provided in the catalog. Source: Alkaram_Product_Catalog_3_b6nz.pdf'
    }
    if (prompt.includes('Meadow Print Lawn 3-Piece: printed cotton lawn')) {
      if (prompt.includes('return or exchange') && !prompt.includes('fabric')) return HONEST_REFUSAL
      return 'The fabric listed for the Meadow Print Lawn 3-Piece is cotton lawn, while the price is not provided in the catalog. Source: Alkaram_Product_Catalog_3_b6nz.pdf'
    }
    if (prompt.includes('Returns are allowed within 15 days')) {
      if (prompt.includes('fabric and price')) {
        return 'I do not have access to that information. Source: Alkaram_Customer_Help_Guide_4_navf.pdf'
      }
      // Own draft itself incomplete, exactly as live.
      return 'Refunds are usually paid to the original payment method after approval. Source: Alkaram_Customer_Help_Guide_4_navf.pdf'
    }
    if (system.includes('Reply with this exact message')) return HONEST_REFUSAL
    return 'Stubbed answer.'
  })
}

test('round13: consulted citation is grounded, sources list catalog and help guide', async () => {
  const { bId } = await seedAlkaramExactPair()
  installRound13Responder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'What fabric and price are listed for the Meadow Print Lawn 3-Piece?',
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.ok(result.output.includes('cotton lawn'), result.output)
  assert.strictEqual(result.grounded, true, `consulted citation must be grounded: ${JSON.stringify(result.trace)}`)
  const names = (result.sources ?? []).map((s) => s.documentName)
  assert.ok(names.includes('Alkaram_Product_Catalog_3_b6nz.pdf'), `catalog in sources: ${names}`)
  assert.ok(names.includes('Alkaram_Customer_Help_Guide_4_navf.pdf'), `help guide in sources: ${names}`)
  assert.ok(!/citation was invented/i.test(JSON.stringify(result.trace ?? [])), `no invented-citation flag: ${JSON.stringify((result.trace??[]).map(t=>[t.name,t.summary,t.evaluation]))}`)
})

test('round13: pure policy skips consult, complete own-doc answer, no child leak', async () => {
  const { bId } = await seedAlkaramExactPair()
  installRound13Responder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'Can I return or exchange items, and how is my refund paid?',
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  assert.ok(result.output.includes('15 days'), `returns window kept: ${result.output}`)
  assert.ok(/original payment method/i.test(result.output), result.output)
  const askStep = (result.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.ok(!askStep || askStep.status === 'skipped', `pure policy must not consult: ${JSON.stringify(askStep)}`)
  assert.ok(!/search did not return|Retrieve Product Catalog|failed step/i.test(JSON.stringify(result.warnings ?? [])),
    `child failure leaked: ${JSON.stringify(result.warnings)}`)
})

test('round13: product-plus-policy question still consults', async () => {
  const { bId } = await seedAlkaramExactPair()
  installRound13Responder()
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'What fabric is the Meadow Print Lawn 3-Piece, and can I return or exchange it?',
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 800))
  const askStep = (result.trace ?? []).find((s) => s.type === 'executeWorkflow')
  assert.ok(askStep && askStep.ok && askStep.status !== 'skipped', 'both-parts question consults')
  assert.ok(result.output.includes('cotton lawn'), `${result.output} :: ${JSON.stringify((result.trace??[]).map(t=>[t.name,t.summary]))}`)
})

test('round13 universal: invariants hold across domains, no agent-specific logic', () => {
  const { isPurePolicyQuestion, isHandledChildWarning, missingSourceSentences } =
    require('@/lib/workflow/agentCall')
  // Pure own-domain questions (any store/support agent).
  for (const q of [
    'Can I return or exchange items, and how is my refund paid?',
    'How long does delivery take and can I track my order?',
    'What payment methods do you accept?',
  ]) assert.strictEqual(isPurePolicyQuestion(q), true, q)
  // Product/both/research/email questions never skip consult.
  for (const q of [
    'What fabric and price are listed for this item?',
    'What size is available, and can I return it?',
    'Summarise the research findings and email them to the team',
    'Hello, how are you today?',
  ]) assert.strictEqual(isPurePolicyQuestion(q), false, q)
  // Handled child failures suppressed for any nested call; keys surface.
  for (const w of [
    'failed step: Retrieve Catalog: The search did not return results for "x"',
    'Retrieved 0 grounded chunk(s).',
    'failed step: Search Docs: no relevant documents found',
  ]) assert.strictEqual(isHandledChildWarning(w), true, w)
  assert.strictEqual(isHandledChildWarning('Your OpenRouter key failed — add a working key'), false)
  // Multi-part completeness for any own-doc agent.
  const missing = missingSourceSentences(
    'Refunds go to the original payment method.',
    ['Returns are allowed within 15 days. Refunds go to the original payment method.'],
    'Can I return items, and how is my refund paid?',
  )
  assert.deepStrictEqual(missing, ['Returns are allowed within 15 days.'])
  // No false append when answer already complete or sentence unrelated.
  assert.deepStrictEqual(missingSourceSentences(
    'Returns are allowed within 15 days and refunds go to the original payment method.',
    ['Returns are allowed within 15 days. The office opens at 9 in the morning.'],
    'Can I return items, and how is my refund paid?',
  ), [])
})
