/**
 * Save-time fidelity contract tests (FP1 / R5.2).
 *
 * Fixed behaviour under test:
 * - PATCH /api/agents/[id] accepts `fidelityContext` as a check-only
 *   input: it is used for the save-time fidelity comparison and NEVER
 *   persisted to the agent doc. Any other unknown field is still rejected
 *   exactly as today.
 * - A save with no `fidelityContext` is a manual edit: it saves silently,
 *   with no warning and no change to the response shape.
 * - A Helper save (context present) whose merged graph is missing a
 *   requested step, gained an unrequested step, or dropped/changed a
 *   pre-merge step still saves (200) but returns `fidelityWarning`
 *   naming the gap.
 * - A present-but-malformed `fidelityContext` is a 400, never a silent
 *   skip of the check.
 *
 * NOTE (Lane E registration): this file is not required by
 * tests/phase3/run.cjs yet — that one-line registration is the merge
 * step's job, not a product-file change. Run it standalone after the
 * phase-3 compile with:
 *   node -e "require('./tests/phase3/hooks.cjs'); require('./tests/phase3/cases/agent-save-fidelity.cjs'); require('./tests/phase3/harness.cjs').run()"
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const agentById = require('@/app/api/agents/[id]/handler')

const CONTRACT_PROMPT =
  'Build an agent that watches our support inbox, reads the attached help files for the answer, drafts a reply, asks a person to check it before sending, and then sends it.'

function node(id, type, name, config) {
  return { id, name, type, description: '', config: config || {}, position: { x: 260, y: 80 } }
}

function graph(nodes) {
  const edges = []
  for (let i = 0; i + 1 < nodes.length; i++) {
    edges.push({ id: `e${i + 1}`, source: nodes[i].id, target: nodes[i + 1].id })
  }
  return { nodes, edges }
}

const BEFORE_NODES = [
  node('t', 'trigger', 'Trigger'),
  node('l', 'llm', 'Llm'),
  node('o', 'output', 'Output'),
]

const FULL_NODES = [
  node('t', 'trigger', 'Trigger'),
  node('r', 'rag', 'Rag'),
  node('l', 'llm', 'Llm'),
  node('c', 'condition', 'Condition', { condition: { field: 'state', operator: 'contains', value: 'yes' } }),
  node('a', 'api', 'Api'),
  node('o', 'output', 'Output'),
]

const CONTEXT = {
  prompt: CONTRACT_PROMPT,
  preMergeNodes: [
    { id: 't', type: 'trigger', name: 'Trigger' },
    { id: 'l', type: 'llm', name: 'Llm' },
    { id: 'o', type: 'output', name: 'Output' },
  ],
}

async function seedAgent() {
  jwtFake.__setToken('tok-user-a')
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'FP1 Agent',
    prompt: 'Answer briefly.',
    workflow: graph(BEFORE_NODES),
    status: 'draft',
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

async function patchAgent(agentId, body) {
  const res = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId}`, { method: 'PATCH', body }),
    { params: Promise.resolve({ id: agentId }) },
  )
  return { res, body: await readJson(res) }
}

function storedAgent() {
  return dbFake.__dump('agents')[0]
}

test('agent-save-fidelity: manual edit (no context) saves silently with no warning', async () => {
  const agentId = await seedAgent()
  // A hand-added api step, no fidelityContext: a legitimate manual edit.
  const edited = graph([...BEFORE_NODES, node('a', 'api', 'Api')])
  const { res, body } = await patchAgent(agentId, { workflow: edited })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual('fidelityWarning' in body, false, 'manual edit must not add a warning field')
  assert.strictEqual(storedAgent().workflow.nodes.length, 4, 'the hand-added step is saved')
  assert.strictEqual('fidelityContext' in storedAgent(), false, 'no context is stored')
})

test('agent-save-fidelity: clean Helper save carries no warning', async () => {
  const agentId = await seedAgent()
  const { res, body } = await patchAgent(agentId, {
    workflow: graph(FULL_NODES),
    fidelityContext: CONTEXT,
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual('fidelityWarning' in body, false, 'a clean Helper save must not warn')
  assert.strictEqual(storedAgent().workflow.nodes.length, 6, 'the merged graph is saved')
  assert.strictEqual('fidelityContext' in storedAgent(), false, 'the context is never persisted')
})

test('agent-save-fidelity: Helper save missing a requested step warns and still saves', async () => {
  const agentId = await seedAgent()
  // The api node was dropped between merge and save.
  const dropped = graph(FULL_NODES.filter((n) => n.type !== 'api'))
  const { res, body } = await patchAgent(agentId, {
    workflow: dropped,
    fidelityContext: CONTEXT,
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(typeof body.fidelityWarning, 'string', 'a warning must be returned')
  assert.ok(
    body.fidelityWarning.includes('Dropped requested steps: api.'),
    `warning must name the dropped step, got: ${body.fidelityWarning}`,
  )
  // The save still landed: the submitted (api-less) graph is stored.
  assert.strictEqual(storedAgent().workflow.nodes.length, 5, 'the save still succeeds')
  assert.strictEqual(
    storedAgent().workflow.nodes.some((n) => n.type === 'api'),
    false,
    'the stored graph is the submitted one',
  )
  assert.strictEqual('fidelityContext' in storedAgent(), false, 'the context is never persisted')
})

test('agent-save-fidelity: Helper save that dropped a pre-merge step warns naming it', async () => {
  const agentId = await seedAgent()
  const droppedPre = graph(FULL_NODES.filter((n) => n.id !== 'l'))
  const { res, body } = await patchAgent(agentId, {
    workflow: droppedPre,
    fidelityContext: CONTEXT,
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(typeof body.fidelityWarning, 'string', 'a warning must be returned')
  assert.ok(
    body.fidelityWarning.includes('Removed pre-existing steps: "Llm" (llm).'),
    `warning must name the removed pre-merge step, got: ${body.fidelityWarning}`,
  )
  assert.strictEqual(storedAgent().workflow.nodes.length, 5, 'the save still succeeds')
})

test('agent-save-fidelity: Helper save that gained an unrequested step warns naming it', async () => {
  const agentId = await seedAgent()
  const docContext = { prompt: 'Answer questions from my uploaded documents.', preMergeNodes: [] }
  const withApi = graph([
    node('t', 'trigger', 'Trigger'),
    node('r', 'rag', 'Rag'),
    node('l', 'llm', 'Llm'),
    node('a', 'api', 'Api'),
    node('o', 'output', 'Output'),
  ])
  const { res, body } = await patchAgent(agentId, {
    workflow: withApi,
    fidelityContext: docContext,
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(typeof body.fidelityWarning, 'string', 'a warning must be returned')
  assert.ok(
    body.fidelityWarning.includes('Added steps not requested: api.'),
    `warning must name the added step, got: ${body.fidelityWarning}`,
  )
})

test('agent-save-fidelity: unknown field still rejected; malformed context is 400', async () => {
  const agentId = await seedAgent()
  const badField = await patchAgent(agentId, {
    workflow: graph(BEFORE_NODES),
    bogus: 1,
  })
  assert.strictEqual(badField.res.status, 400, JSON.stringify(badField.body))
  assert.ok(
    String(badField.body.error || '').includes('bogus'),
    `rejection must name the field, got: ${JSON.stringify(badField.body)}`,
  )
  const badContext = await patchAgent(agentId, {
    workflow: graph(BEFORE_NODES),
    fidelityContext: { prompt: CONTRACT_PROMPT },
  })
  assert.strictEqual(badContext.res.status, 400, JSON.stringify(badContext.body))
  assert.ok(
    String(badContext.body.error || '').includes('fidelityContext'),
    `rejection must name the context, got: ${JSON.stringify(badContext.body)}`,
  )
  // Neither rejected save touched the stored graph.
  assert.strictEqual(storedAgent().workflow.nodes.length, 3, 'rejected saves store nothing')
})
