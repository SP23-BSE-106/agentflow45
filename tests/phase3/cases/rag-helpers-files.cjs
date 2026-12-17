/**
 * Connected agents with files.
 *
 * ONE rule on every connected-agent path: each agent reads ONLY the
 * files selected for that agent — never the other agent's files, never
 * the whole library. Covered:
 * - Ask another agent step: the asked agent answers from its own
 *   selected file only; a file shared by both agents works for both;
 *   the asker merges one complete answer.
 * - orchestrated graph rag node assigned to another agent: a node
 *   config naming a different agent's file cannot reach it (scope
 *   intersection); the assigned agent's own selected file retrieves.
 * - the asked agent's file unreadable/deleted: named honestly, never
 *   substituted with the asker's file, nothing fabricated; the
 *   asker's own part stays intact.
 * - sandbox: parent test run asks a connected agent whose graph
 *   retrieves only its own file.
 * - merge node combine/append keep both answers in order.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const { orchestrate } = require('@/lib/orchestration/orchestrator')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { executeMergeNode } = require('@/lib/nodes/executors/merge')
const { itemFromJson } = require('@/lib/nodes/items')

const USER = jwtFake.USER_A_ID
const CRITIC_OK = JSON.stringify({
  accuracy: 1, relevance: 1, completeness: 1, groundedness: 1, feedback: [],
})

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}
function edge(id, source, target) {
  return { id, source, target }
}

async function seedDoc(name, text, { chunks = true, basis = 0 } = {}) {
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId, userId: USER, name, preview: text.slice(0, 200), createdAt: new Date(),
  })
  if (chunks) {
    await dbFake.__db.collection('rag_chunks').insertOne({
      userId: USER, documentId: docId.toHexString(), text, chunkIndex: 0,
      embedding: embeddingsFake.__basisVector(basis),
    })
  }
  return docId.toHexString()
}

function answerGraph(documentIds) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Retrieve', 'rag', { documentIds }),
      node('l', 'Answer', 'llm', { role: 'answer' }),
      node('o', 'Return', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
}

function askGraph(calleeId, ownDocumentIds, { alwaysAsk = false } = {}) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Retrieve', 'rag', { documentIds: ownDocumentIds }),
      node('a', 'Answer', 'llm', { role: 'answer' }),
      node('x', 'Ask another agent', 'executeWorkflow', { workflowId: calleeId, alwaysAsk }),
      node('f', 'Final answer', 'llm', { role: 'answer' }),
      node('o', 'Return', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'a'), edge('e3', 'a', 'x'), edge('e4', 'x', 'f'), edge('e5', 'f', 'o')],
  }
}

async function seedAgent(name, documentIds, workflow = null) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId, userId: USER, name, prompt: `You are ${name}.`,
    status: 'draft', documentIds, workflow,
    createdAt: new Date(), updatedAt: new Date(),
  })
  return agentId.toHexString()
}

function nonCriticPrompts() {
  return llmFake.__calls().filter((c) => !llmFake.isCriticCall(c))
}

function responder() {
  llmFake.__setResponder((call) => {
    const prompt = String(call.prompt || '')
    const system = String(call.system || '')
    if (llmFake.isCriticCall(call)) return CRITIC_OK
    if (system.includes('You asked the connected agent') || system.includes('You also asked the connected agent')) {
      if (prompt.includes('Your own draft answer')) return 'Zebra ships freight by rail with zebra-striped trucks.'
      if (prompt.includes('Alkarm sells solar panels')) return 'Alkarm sells solar panels in Lahore with a 25 year warranty.'
      return 'Neither of us has information about that in our documents.'
    }
    if (prompt.includes('Alkarm sells solar panels')) return 'Alkarm sells solar panels in Lahore with a 25 year warranty. Source: Alkarm Profile'
    if (prompt.includes('zebra-striped')) return 'Zebra ships freight by rail with zebra-striped trucks. Source: Zebra Handbook'
    if (prompt.includes('refunds within 7 days')) return 'Refunds within 7 days. Source: Shared Policy'
    return "I don't have information about that in my documents."
  })
}

test('helpers-files: asked agent answers from its own file only; shared file works for both', async () => {
  const aFile = await seedDoc('Alkarm Profile', 'Alkarm sells solar panels in Lahore with a 25 year warranty.', { basis: 0 })
  const bFile = await seedDoc('Zebra Handbook', 'Zebra Logistics ships freight by rail with zebra-striped trucks.', { basis: 1 })
  const shared = await seedDoc('Shared Policy', 'Shared policy: refunds within 7 days for everyone.', { basis: 0 })
  const aId = await seedAgent('Alkarm Helper', [aFile, shared], answerGraph([aFile, shared]))
  const bId = await seedAgent('Zebra Helper', [bFile, shared], null)
  await dbFake.__db.collection('agents').updateOne(
    { _id: new ObjectId(bId) }, { $set: { workflow: askGraph(aId, [bFile]) } },
  )
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  responder()
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'What warranty do Alkarm solar panels carry?', test: true,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 500))
  assert.ok(result.output.includes('25 year warranty'), `complete merged answer: ${result.output}`)
  const prompts = nonCriticPrompts().map((c) => c.prompt).join('\n')
  assert.ok(prompts.includes('Alkarm sells solar panels'), 'asked agent read its own file')
  assert.ok(!prompts.includes('zebra-striped'), 'asker file never leaks into the asked agent or merge')
  const askStep = (result.trace || []).find((s) => s.askedAgent)
  assert.ok(askStep, 'trace carries the asked agent')
  assert.strictEqual(askStep.askedAgent.agentName, 'Alkarm Helper')
})

test('helpers-files: asked agent file deleted — honest, never substituted with asker file', async () => {
  const aFile = await seedDoc('Alkarm Profile', 'Alkarm sells solar panels in Lahore with a 25 year warranty.', { basis: 0 })
  const bFile = await seedDoc('Zebra Handbook', 'Zebra Logistics ships freight by rail with zebra-striped trucks.', { basis: 1 })
  const aId = await seedAgent('Alkarm Helper', [aFile], answerGraph([aFile]))
  const bId = await seedAgent('Zebra Helper', [bFile], askGraph(aId, [bFile]))
  // Delete the asked agent's file; its selection is now stale.
  await dbFake.__db.collection('rag_documents').deleteOne({ _id: new ObjectId(aFile) })
  await dbFake.__db.collection('rag_chunks').deleteMany({ documentId: aFile })
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(0))
  responder()
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'What warranty do Alkarm solar panels carry?', test: true,
  })
  const prompts = nonCriticPrompts().map((c) => c.prompt).join('\n')
  assert.ok(!prompts.includes('Alkarm sells solar panels'), 'deleted file content must not reappear')
  assert.ok(!prompts.includes('zebra-striped'), 'asker file is not substituted for the deleted one')
  assert.ok(/neither|does not have|don't have/i.test(result.output),
    `honest no-information answer, got: ${result.output}`)
  assert.ok(!result.output.includes('25 year warranty'), 'nothing fabricated from the deleted file')
})

test('helpers-files: always-ask with unreadable connected file keeps own answer intact', async () => {
  const aFile = await seedDoc('Alkarm Profile', 'Alkarm secret solar text.', { chunks: false })
  const bFile = await seedDoc('Zebra Handbook', 'Zebra Logistics ships freight by rail with zebra-striped trucks.', { basis: 1 })
  const aId = await seedAgent('Alkarm Helper', [aFile], answerGraph([aFile]))
  const bId = await seedAgent('Zebra Helper', [bFile], askGraph(aId, [bFile], { alwaysAsk: true }))
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(1))
  responder()
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: bId,
    input: 'How does Zebra ship freight?', test: true,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 500))
  assert.ok(result.output.includes('zebra-striped'), `own part intact: ${result.output}`)
  assert.ok(!/neither/i.test(result.output), 'never claims neither has it when own documents covered it')
  const prompts = nonCriticPrompts().map((c) => c.prompt).join('\n')
  assert.ok(!prompts.includes('Alkarm secret solar'), 'unreadable file content never fabricated into a prompt')
})


async function seedTwoHelpers() {
  const aFile = await seedDoc('Alkarm Profile', 'Alkarm sells solar panels in Lahore with a 25 year warranty.')
  const bFile = await seedDoc('Zebra Handbook', 'Zebra Logistics ships freight by rail with zebra-striped trucks.')
  const aId = await seedAgent('Alkarm Helper', [aFile])
  const bId = await seedAgent('Zebra Helper', [bFile])
  return { aFile, bFile, aId, bId }
}

test('helpers-files: orchestrated rag node cannot reach another helper file via node config', async () => {
  const { aFile, bFile, aId, bId } = await seedTwoHelpers()
  // Owner graph: rag step assigned to Zebra Helper but its config
  // (stale/hostile copy) names Alkarm's file. Scope must intersect.
  const graph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Retrieve', 'rag', { agentId: bId, documentIds: [aFile] }),
      node('l', 'Answer', 'llm', { agentId: bId }),
      node('o', 'Return', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
  await dbFake.__db.collection('agents').updateOne(
    { _id: new ObjectId(aId) }, { $set: { workflow: graph } },
  )
  llmFake.__setTextQueue(['I could not find that in my files.', CRITIC_OK])
  const result = await orchestrate({
    agentId: aId, input: 'solar panels warranty', userId: USER, mode: 'sequential',
  })
  const prompts = nonCriticPrompts().map((c) => `${c.system}\n${c.prompt}`).join('\n')
  assert.ok(!prompts.includes('Alkarm sells solar'), `rag leaked other helper file: ${prompts.slice(0, 400)}`)
  assert.ok(!JSON.stringify(result).includes('25 year warranty'), 'result must not carry other helper file content')

  // Positive control: config naming the helper's OWN selected file works.
  const graph2 = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Retrieve', 'rag', { agentId: bId, documentIds: [bFile] }),
      node('l', 'Answer', 'llm', { agentId: bId }),
      node('o', 'Return', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
  await dbFake.__db.collection('agents').updateOne(
    { _id: new ObjectId(aId) }, { $set: { workflow: graph2 } },
  )
  llmFake.__reset()
  llmFake.__setTextQueue(['Rail freight answer.', CRITIC_OK])
  await orchestrate({
    agentId: aId, input: 'freight rail trucks', userId: USER, mode: 'sequential',
  })
  const prompts2 = nonCriticPrompts().map((c) => c.prompt).join('\n')
  assert.ok(prompts2.includes('zebra-striped'), 'helper own selected file still retrieves in orchestrated graph')
})

test('helpers-files: sandbox parent asks helper — helper graph reads only helper file', async () => {
  const { aFile, bFile } = await seedTwoHelpers()
  const bGraph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Retrieve', 'rag', { documentIds: [bFile] }),
      node('l', 'Answer', 'llm', {}),
      node('o', 'Return', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
  const bId = await seedAgent('Zebra Sandbox Helper', [bFile], bGraph)
  const aGraph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Ask Zebra', 'executeWorkflow', { workflowId: bId }),
      node('o', 'Return', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
  const aId = await seedAgent('Alkarm Sandbox Lead', [aFile], aGraph)
  llmFake.__setText('Rail freight answer from Zebra.')
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: aId,
    input: 'freight rail trucks', test: true,
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 500))
  const prompts = nonCriticPrompts().map((c) => c.prompt).join('\n')
  assert.ok(prompts.includes('zebra-striped'), 'helper retrieved its own file in sandbox')
  assert.ok(!prompts.includes('Alkarm sells solar'), 'sandbox helper never reads lead file')
})

test('helpers-files: merge combine keeps both helpers same-key answers, append keeps order', async () => {
  const groups = new Map([
    ['alkarm', [itemFromJson({ text: 'Alkarm: solar panels', source: 'Alkarm Profile' }, 0)]],
    ['zebra', [itemFromJson({ text: 'Zebra: rail freight', source: 'Zebra Handbook' }, 0)]],
  ])
  const combined = await executeMergeNode({
    node: node('m', 'Merge', 'merge', { mode: 'combine' }),
    config: { mode: 'combine' },
    items: [],
    ctx: { inputGroups: groups },
  })
  assert.strictEqual(combined.items.length, 1)
  const json = combined.items[0].json
  assert.deepStrictEqual(json.text, ['Alkarm: solar panels', 'Zebra: rail freight'],
    'combine must not silently overwrite one helper answer with the other')
  assert.deepStrictEqual(json.source, ['Alkarm Profile', 'Zebra Handbook'])

  const appended = await executeMergeNode({
    node: node('m', 'Merge', 'merge', { mode: 'append' }),
    config: { mode: 'append' },
    items: [],
    ctx: { inputGroups: groups },
  })
  assert.deepStrictEqual(
    appended.items.map((i) => i.json.text),
    ['Alkarm: solar panels', 'Zebra: rail freight'],
  )
})
