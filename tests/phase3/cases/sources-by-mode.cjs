/**
 * Sources by mode (Lane E, Zohaib 2026-12-17): sources/citations/chunk
 * refs ONLY in the Testing Sandbox. Deployment mode — published agent
 * chat through /api/execute, trigger answers, downstream helper
 * answers folded into a deployed reply — is clean, enforced
 * server-side: the deployment payload carries no source fields at
 * all (asserted on the raw JSON text and its keys), not just a hidden
 * UI block. The owner's run record keeps the sources for debugging.
 *
 * Seeded/stubbed throughout (fake DB, fake LLM, fake embeddings): a
 * "Refund Policy" document is retrieved for real by the rag node and
 * the stubbed model answers with an inline citation, exactly the
 * shape the citation prompt produces.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const crypto = require('node:crypto')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const executeRoute = require('@/app/api/execute/handler')
const { stripSourceMarkers, deploymentAnswerText } = require('@/lib/workflow/sourceVisibility')

const USER = jwtFake.USER_A_ID
const CITED =
  'According to Refund Policy, refunds take seven days. Source: Refund Policy'
const DOC = 'Refund Policy'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target) {
  return { id, source, target }
}

/** trigger → rag → answer → output, over the seeded document. */
function docGraph(documentIds) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Search Files', 'rag', { documentIds }),
      node('l', 'Answer', 'llm', { role: 'answer', systemPrompt: 'Answer from the files.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
}

async function seedDoc() {
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId,
    userId: USER,
    name: DOC,
    preview: 'Refunds take seven days.',
    createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: docId.toHexString(),
    text: 'Refunds take seven days from the purchase date.',
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  return docId.toHexString()
}

/** A published agent: draft and deployed snapshot are the same graph. */
async function seedPublishedAgent(name, workflow, documentIds) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name,
    prompt: `You are ${name}.`,
    status: 'active',
    workflow,
    deployedWorkflow: workflow,
    deployedDocumentIds: documentIds ?? null,
    documentIds: documentIds ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

async function seedApiKey() {
  const rawKey = 'sources-by-mode-test-key'
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex')
  await dbFake.__db.collection('personal_api_keys').insertOne({
    userId: USER,
    keyHash,
    name: 'test key',
    createdAt: new Date(),
  })
  return rawKey
}

let ipCounter = 0
function nextIp() {
  ipCounter += 1
  return `203.0.113.${ipCounter}`
}

async function callExecute(body, headers = {}) {
  const res = await executeRoute.POST(
    req('http://localhost:3000/api/execute', {
      headers: { 'x-forwarded-for': nextIp(), ...headers },
      body,
    }),
  )
  const text = await res.text()
  return { status: res.status, text, body: JSON.parse(text) }
}

/** Zero source markers/fields anywhere in a deployment payload. */
function assertDeploymentClean(text, body) {
  for (const marker of ['Source:', DOC, '"sources"', '"grounded"', '"citationCheck"', '"documentName"', '"documentId"', '"chunkIndex"', 'chunk']) {
    assert.ok(!text.includes(marker), `deployment payload leaked ${marker}: ${text}`)
  }
  assert.ok(!('sources' in body), 'deployment payload has a sources key')
  assert.ok(!('grounded' in body), 'deployment payload has a grounded key')
  for (const step of body.trace ?? []) {
    assert.ok(!('citationCheck' in step), 'deployment trace step has citationCheck')
    assert.ok(!('grounded' in step), 'deployment trace step has grounded')
    assert.ok(!('askedAgent' in step), 'deployment trace step has askedAgent')
  }
}

// ── Unit: the scrub itself ──────────────────────────────────────────────

test('sources-by-mode: scrub removes citations, blocks and chunk refs, keeps prose', () => {
  assert.strictEqual(
    stripSourceMarkers('Refunds take seven days. Source: Refund Policy'),
    'Refunds take seven days.',
  )
  assert.strictEqual(
    stripSourceMarkers('Refunds take seven days (Source: Refund Policy).'),
    'Refunds take seven days.',
  )
  assert.strictEqual(
    stripSourceMarkers('Answer.\n\nSources:\n- Refund Policy\n- Billing Policy'),
    'Answer.',
  )
  assert.strictEqual(
    stripSourceMarkers('Refunds take seven days [Passage 2 — Source: Refund Policy, chunk 3].'),
    'Refunds take seven days.',
  )
  assert.strictEqual(
    stripSourceMarkers(CITED, [{ documentName: DOC, documentId: 'abc123def456' }]),
    'According to our records, refunds take seven days.',
  )
  // Ordinary prose with the word "source" is not a citation.
  assert.strictEqual(
    stripSourceMarkers('The source of the river is a spring. Sources of funding include grants.'),
    'The source of the river is a spring. Sources of funding include grants.',
  )
  // Structured JSON answers keep their shape, minus source keys.
  assert.strictEqual(
    deploymentAnswerText('{"answer":"Seven days. Source: Refund Policy","sources":[{"documentName":"Refund Policy"}],"grounded":true}'),
    '{"answer":"Seven days."}',
  )
})

// ── Sandbox shows sources; published execute is clean ───────────────────

test('sources-by-mode: sandbox (test) shows sources and the citation', async () => {
  const docId = await seedDoc()
  const agentId = await seedPublishedAgent('Refund Agent', docGraph([docId]), [docId])
  jwtFake.__setToken('tok-user-a')
  llmFake.__setText(CITED)
  const { status, body } = await callExecute({
    agentId,
    input: 'How long do refunds take?',
    test: true,
  })
  assert.strictEqual(status, 200, JSON.stringify(body))
  assert.ok(Array.isArray(body.sources) && body.sources.length >= 1, `sandbox sources: ${JSON.stringify(body.sources)}`)
  assert.strictEqual(body.sources[0].documentName, DOC)
  assert.ok(body.output.includes(`Source: ${DOC}`), `sandbox output lost its citation: ${body.output}`)
})

test('sources-by-mode: published execute (API key) has zero source markers or fields', async () => {
  const docId = await seedDoc()
  const agentId = await seedPublishedAgent('Refund Agent', docGraph([docId]), [docId])
  const rawKey = await seedApiKey()
  llmFake.__setText(CITED)
  const { status, text, body } = await callExecute(
    { agentId, input: 'How long do refunds take?' },
    { Authorization: `Bearer ${rawKey}` },
  )
  assert.strictEqual(status, 200, text)
  assert.strictEqual(body.deployed, true)
  assert.ok(body.output.includes('refunds take seven days'), body.output)
  assertDeploymentClean(text, body)
  // The owner's run record still carries the sources for debugging.
  const rows = await dbFake.__db.collection('workflow_runs').find({}).toArray()
  assert.ok(rows.length >= 1, 'no run row recorded')
  const rowText = JSON.stringify(rows)
  assert.ok(rowText.includes(DOC), 'owner run record lost the source document')
})

test('sources-by-mode: signed-in non-test execute is deployment too', async () => {
  const docId = await seedDoc()
  const agentId = await seedPublishedAgent('Refund Agent', docGraph([docId]), [docId])
  jwtFake.__setToken('tok-user-a')
  llmFake.__setText(CITED)
  const { status, text, body } = await callExecute({
    agentId,
    input: 'How long do refunds take?',
  })
  assert.strictEqual(status, 200, text)
  assertDeploymentClean(text, body)
})

// ── Combined helper answer: sandbox attributed, deployment clean ────────

test('sources-by-mode: helper answer attributed in sandbox, clean in deployment', async () => {
  const docId = await seedDoc()
  const helperId = await seedPublishedAgent('Refund Helper', docGraph([docId]), [docId])
  const parentGraph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Ask Refund Helper', 'executeWorkflow', { workflowId: helperId }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
  const parentId = await seedPublishedAgent('Front Desk', parentGraph, [])
  jwtFake.__setToken('tok-user-a')
  llmFake.__setText(CITED)

  const sandbox = await callExecute({
    agentId: parentId,
    input: 'How long do refunds take?',
    test: true,
  })
  assert.strictEqual(sandbox.status, 200, sandbox.text)
  assert.ok(
    sandbox.body.output.includes(`Source: ${DOC}`),
    `sandbox combined answer lost helper attribution: ${sandbox.body.output}`,
  )

  const deployed = await callExecute({
    agentId: parentId,
    input: 'How long do refunds take?',
  })
  assert.strictEqual(deployed.status, 200, deployed.text)
  assert.ok(deployed.body.output.includes('refunds take seven days'), deployed.body.output)
  assertDeploymentClean(deployed.text, deployed.body)
})
