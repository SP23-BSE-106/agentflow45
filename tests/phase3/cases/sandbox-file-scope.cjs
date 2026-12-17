/**
 * Sandbox file scope (2026-12-16, Zohaib's alkarm report).
 *
 * ONE rule: only the specific files selected for the specific agent
 * exist in that agent's context. Two documents seeded — Alkarm (A,
 * selected) and Zebra Logistics (B, not selected) — and every surface
 * must behave as if B does not exist for this agent:
 * - suggested questions generated from A only (prompt contains no B),
 * - agent files endpoint lists/counts A only,
 * - sandbox retrieval (rag node under run scope) answers from A only,
 * - agent with no files: no suggestions, no LLM call,
 * - deleted A: gone from list, suggestions, and the agent's selection;
 *   B untouched in the library,
 * - detached test run: no suggestions even though A is selected.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const agentFiles = require('@/app/api/agents/[id]/files/handler')
const ragUpload = require('@/app/api/rag/upload/handler')

const USER = jwtFake.USER_A_ID

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

async function seedDoc(name, text) {
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId, userId: USER, name, preview: text.slice(0, 200), createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: docId.toHexString(), text, chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  return docId.toHexString()
}

function supportGraph(documentIds) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('g', 'Welcome', 'llm', { role: 'greet' }),
      node('s', 'Suggested Questions', 'llm', { role: 'suggest' }),
      node('r', 'Retrieve Context', 'rag', { documentIds }),
      node('a', 'Answer', 'llm', { role: 'answer' }),
      node('o', 'Return', 'output'),
    ],
    edges: [
      { id: 'e1', source: 't', target: 'g' },
      { id: 'e2', source: 'g', target: 's' },
      { id: 'e3', source: 's', target: 'r' },
      { id: 'e4', source: 'r', target: 'a' },
      { id: 'e5', source: 'a', target: 'o' },
    ],
  }
}

async function seedAgent(documentIds) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId, userId: USER, name: 'Alkarm Agent', status: 'draft',
    greeting: 'Hello from Alkarm.', documentIds,
    workflow: supportGraph(documentIds),
    createdAt: new Date(), updatedAt: new Date(),
  })
  return agentId.toHexString()
}

async function seedTwoDocs() {
  const a = await seedDoc('Alkarm Company Profile', 'Alkarm sells solar panels in Lahore with a 25 year warranty.')
  const b = await seedDoc('Zebra Logistics Handbook', 'Zebra Logistics ships freight by rail with zebra-striped trucks.')
  return { a, b }
}

test('scope: suggestions come only from the selected file, never the library', async () => {
  const { a } = await seedTwoDocs()
  const agentId = await seedAgent([a])
  llmFake.__setText('What warranty do Alkarm solar panels carry?\nWhere is Alkarm based?\nWhat does Alkarm sell?\nHow long is the Alkarm warranty?')
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId, input: '', opening: true, test: true,
  })
  assert.strictEqual(result.opening, true)
  assert.ok(result.suggestions.length >= 3, `suggestions: ${JSON.stringify(result.suggestions)}`)
  const prompt = llmFake.__calls().map((c) => c.prompt).join('\n')
  assert.ok(prompt.includes('Alkarm Company Profile'), 'prompt names the selected file')
  assert.ok(!prompt.includes('Zebra'), 'prompt must never mention the unselected file')
  assert.ok(!prompt.toLowerCase().includes('zebra-striped'), 'prompt must never sample unselected chunks')
})

test('scope: agent files endpoint lists and counts only selected files', async () => {
  const { a } = await seedTwoDocs()
  const agentId = await seedAgent([a])
  jwtFake.__setToken('tok-user-a')
  const res = await agentFiles.GET(
    req(`http://localhost:3000/api/agents/${agentId}/files`, { method: 'GET' }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const data = await readJson(res)
  assert.strictEqual(res.status, 200)
  assert.strictEqual(data.documents, 1)
  assert.strictEqual(data.files.length, 1)
  assert.strictEqual(data.files[0].name, 'Alkarm Company Profile')
})

test('scope: agent with no files gets no suggestions and no LLM call', async () => {
  await seedTwoDocs()
  const agentId = await seedAgent([])
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId, input: '', opening: true, test: true,
  })
  assert.deepStrictEqual(result.suggestions, [])
  assert.strictEqual(llmFake.__calls().length, 0, 'no files selected = no suggestion LLM call')
})

test('scope: detached test run suggests nothing even with a selected file', async () => {
  const { a } = await seedTwoDocs()
  const agentId = await seedAgent([a])
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId, input: '', opening: true, test: true, filesDetached: true,
  })
  assert.deepStrictEqual(result.suggestions, [])
  assert.strictEqual(llmFake.__calls().length, 0)
})

test('scope: rag retrieval under run scope cannot reach unselected chunks', async () => {
  const { a, b } = await seedTwoDocs()
  // Node config (stale/hostile) names B, run scope selects only A:
  // intersection wins, B is unreachable.
  const result = await runWorkflowNode({
    node: node('r', 'Retrieve Context', 'rag', { documentIds: [b] }),
    userId: USER, input: 'zebra freight rail', originalInput: 'zebra freight rail',
    runContext: { documentScope: { kind: 'selected', documentIds: [a] } },
  })
  assert.ok(!result.state.toLowerCase().includes('zebra-striped'), `state leaked B chunk: ${result.state}`)
  assert.ok(!result.state.includes('Zebra Logistics'), 'state must not carry B content')
  assert.ok(!(result.sources ?? []).some((s) => s.documentId === b), 'sources must not name B')
})

test('scope: deleting the selected file purges it everywhere; other file intact', async () => {
  const { a, b } = await seedTwoDocs()
  const agentId = await seedAgent([a])
  jwtFake.__setToken('tok-user-a')
  const del = await ragUpload.DELETE(
    req('http://localhost:3000/api/rag/upload', { method: 'DELETE', body: { documentId: a } }),
  )
  assert.strictEqual(del.status, 200)
  // Agent selection purged (record + rag step).
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentId) })
  assert.deepStrictEqual(agent.documentIds, [])
  const ragNode = agent.workflow.nodes.find((n) => n.type === 'rag')
  assert.deepStrictEqual(ragNode.config.documentIds, [])
  // Files endpoint: nothing listed.
  const res = await agentFiles.GET(
    req(`http://localhost:3000/api/agents/${agentId}/files`, { method: 'GET' }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const data = await readJson(res)
  assert.strictEqual(data.documents, 0)
  assert.deepStrictEqual(data.files, [])
  // Suggestions: none, no LLM call — deleted file suggests nothing,
  // and B (still in the library) is not substituted.
  const result = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId, input: '', opening: true, test: true,
  })
  assert.deepStrictEqual(result.suggestions, [])
  assert.strictEqual(llmFake.__calls().length, 0)
  // B intact in the library.
  const bDoc = await dbFake.__db.collection('rag_documents').findOne({ _id: new ObjectId(b) })
  assert.ok(bDoc, 'unselected file must survive the delete')
  const bChunks = await dbFake.__db.collection('rag_chunks').countDocuments({ documentId: b })
  assert.strictEqual(bChunks, 1)
})

test('scope: attach endpoint selects exactly that file for the agent', async () => {
  const { a, b } = await seedTwoDocs()
  const agentId = await seedAgent([])
  jwtFake.__setToken('tok-user-a')
  const res = await agentFiles.POST(
    req(`http://localhost:3000/api/agents/${agentId}/files`, { method: 'POST', body: { documentId: a } }),
    { params: Promise.resolve({ id: agentId }) },
  )
  assert.strictEqual(res.status, 200)
  const agent = await dbFake.__db.collection('agents').findOne({ _id: new ObjectId(agentId) })
  assert.deepStrictEqual(agent.documentIds, [a])
  assert.deepStrictEqual(agent.workflow.nodes.find((n) => n.type === 'rag').config.documentIds, [a])
  assert.ok(!agent.documentIds.includes(b))
})
