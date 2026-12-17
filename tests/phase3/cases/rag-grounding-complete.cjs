/**
 * RAG answer-grounding verification tests (eval-fix Lane 3 — R4).
 *
 * Fixed behaviour under test:
 * - Every grounded answer is verified AFTER generation: citations in the
 *   answer are cross-checked against the sources actually retrieved
 *   (`verifyAnswerGrounding`, which wraps the previously dead
 *   `citedNamesAreReal` — zero callers before this fix). An invented
 *   citation is flagged on the run/step and the answer is not presented
 *   as grounded.
 * - Both answer paths are covered: the node path (the answer-role LLM
 *   node in nodeRunner.ts, which derives the RetrievalOutcome into run
 *   context) and the no-graph path in runWorkflow.ts (which builds the
 *   answer from retrieved context and used to return `grounded: true`
 *   unconditionally).
 * - Honest refusals are unchanged: no-documents / no-relevant-chunks
 *   still refuse in plain words, with nothing verified (nothing was
 *   generated).
 *
 * The invented-citation cases are the proof the verification call is
 * live: each asserts `grounded === false` plus the invented name on the
 * step/run record — every one of those assertions fails if the
 * verification call is removed, because the old code returned
 * `grounded: true` (no-graph) or no grounding flag at all (node path).
 *
 * Fixtures are built from parts at runtime; no key-shaped literals.
 * Runs standalone via the phase-3 harness (node with tests/phase3/run.cjs
 * loading this file); the coordinator registers it in run.cjs at merge.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const { NO_DOCUMENTS_MESSAGE, NO_RELEVANT_DOCUMENTS_MESSAGE } = require('@/lib/rag/grounding')
const { citedNamesAreReal, verifyAnswerGrounding } = require('@/lib/workflow/citationPrompt')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')

const USER = jwtFake.USER_A_ID

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target) {
  return { id, source, target }
}

/** trigger → rag → llm → output (legacy only, so runWorkflow takes the string path). */
function ragGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Retrieve Context', 'rag', { documentId: 'all' }),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
}

async function seedDoc(name) {
  const id = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: id,
    userId: USER,
    name,
    source: { type: 'text', filename: name },
    preview: `${name} preview...`,
    createdAt: new Date(),
  })
  return id.toString()
}

async function seedChunk(text, vector, documentId) {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId,
    text,
    chunkIndex: 0,
    embedding: vector,
  })
}

async function seedAgent(workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'Test Agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId.toHexString()
}

async function seedGroundedBase() {
  const billingId = await seedDoc('Billing Policy')
  await seedChunk('Billing is monthly.', embeddingsFake.__basisVector(0), billingId)
  return billingId
}

function groundedSources() {
  return [{ text: 'Billing is monthly.', similarity: 0.9, documentId: 'd1', documentName: 'Billing Policy' }]
}

function groundedRunContext() {
  return {
    retrieval: { status: 'grounded', documentNames: ['Billing Policy'] },
    sources: groundedSources(),
  }
}

async function runRow(agentId) {
  const rows = await dbFake.__db.collection('workflow_runs').find({ agentId }).sort({ createdAt: -1 }).toArray()
  return rows[0]
}

// ── Unit: verifyAnswerGrounding ──────────────────────────────────────────

test('grounding-complete: verifyAnswerGrounding passes an answer citing a retrieved document', async () => {
  const real = verifyAnswerGrounding(
    'Billing is monthly.\n\nSource: Billing Policy',
    groundedSources(),
  )
  assert.strictEqual(real.grounded, true, JSON.stringify(real))
  assert.deepStrictEqual(real.cited, ['Billing Policy'])
  assert.deepStrictEqual(real.invented, [])
  assert.strictEqual(real.message, null)

  // Case-insensitive match is a real citation, not an invented one.
  const lower = verifyAnswerGrounding('Billing is monthly.\n\nSource: billing policy', groundedSources())
  assert.strictEqual(lower.grounded, true, JSON.stringify(lower))
})

test('grounding-complete: verifyAnswerGrounding flags an invented citation and names it', async () => {
  const invented = verifyAnswerGrounding(
    'Refunds take thirty days.\n\nSource: Secret Refund Rules',
    groundedSources(),
  )
  assert.strictEqual(invented.grounded, false, JSON.stringify(invented))
  assert.deepStrictEqual(invented.cited, ['Secret Refund Rules'])
  assert.deepStrictEqual(invented.invented, ['Secret Refund Rules'])
  assert.ok(invented.message && invented.message.includes('Secret Refund Rules'), 'message must name the invented citation')

  // Mixed: one real citation does not rescue an invented one.
  const mixed = verifyAnswerGrounding(
    'Billing is monthly.\n\nSource: Billing Policy\n\nSource: Made Up Doc',
    groundedSources(),
  )
  assert.strictEqual(mixed.grounded, false)
  assert.deepStrictEqual(mixed.invented, ['Made Up Doc'])

  // No citations at all: nothing was invented, so the check passes.
  const none = verifyAnswerGrounding('Billing is monthly.', groundedSources())
  assert.strictEqual(none.grounded, true)
  assert.deepStrictEqual(none.cited, [])
})

test('grounding-complete: citedNamesAreReal agrees with verifyAnswerGrounding (one extractor)', async () => {
  const answer = 'Billing is monthly.\n\nSource: Billing Policy\n\nSource: Made Up Doc'
  const check = citedNamesAreReal(answer, groundedSources())
  const verified = verifyAnswerGrounding(answer, groundedSources())
  assert.strictEqual(check.ok, verified.grounded)
  assert.deepStrictEqual(check.cited, verified.cited)
  assert.deepStrictEqual(check.invented, verified.invented)
})

// ── Node path: runLlmNode answer node ────────────────────────────────────

test('grounding-complete: node path — answer citing a retrieved document stays grounded', async () => {
  llmFake.__setText('Billing is monthly.\n\nSource: Billing Policy')
  const runContext = groundedRunContext()
  const result = await runWorkflowNode({
    node: node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
    agent: null,
    userId: USER,
    input: 'Billing is monthly.',
    originalInput: 'What is the billing cycle?',
    runContext,
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.grounded, true, JSON.stringify(result))
  assert.deepStrictEqual(result.citationCheck, { cited: ['Billing Policy'], invented: [] })
})

test('grounding-complete: node path — invented citation is flagged grounded:false and named on the step', async () => {
  // PROOF the verification call is live: with the call removed, this
  // node returns no `grounded` flag and no `citationCheck` at all, so
  // every assertion below fails.
  llmFake.__setText('Refunds take thirty days.\n\nSource: Secret Refund Rules')
  const runContext = groundedRunContext()
  const result = await runWorkflowNode({
    node: node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
    agent: null,
    userId: USER,
    input: 'Billing is monthly.',
    originalInput: 'What is the refund window?',
    runContext,
  })
  assert.strictEqual(result.ok, true, 'the answer exists — it is flagged, not failed')
  assert.strictEqual(result.grounded, false, JSON.stringify(result))
  assert.deepStrictEqual(result.citationCheck, { cited: ['Secret Refund Rules'], invented: ['Secret Refund Rules'] })
  assert.ok(result.summary.includes('Secret Refund Rules'), `step summary must name the invented citation: ${result.summary}`)
  assert.ok(/not retrieved/i.test(result.summary), `step summary must say the citation was not retrieved: ${result.summary}`)
})

test('grounding-complete: node path — answer with no citations passes verification', async () => {
  llmFake.__setText('Billing is monthly.')
  const result = await runWorkflowNode({
    node: node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
    agent: null,
    userId: USER,
    input: 'Billing is monthly.',
    originalInput: 'What is the billing cycle?',
    runContext: groundedRunContext(),
  })
  assert.strictEqual(result.grounded, true, JSON.stringify(result))
  assert.deepStrictEqual(result.citationCheck, { cited: [], invented: [] })
})

test('grounding-complete: node path end-to-end — invented citation is recorded on the trace step', async () => {
  await seedGroundedBase()
  llmFake.__setText('Refunds take thirty days.\n\nSource: Secret Refund Rules')
  const agentId = await seedAgent(ragGraph())
  const result = await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'What is the refund window?' })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.output, 'Refunds take thirty days.\n\nSource: Secret Refund Rules')
  const answerStep = (result.trace ?? []).find((step) => step.name === 'Answer Writer')
  assert.ok(answerStep, 'the answer step must be in the trace')
  assert.ok(
    answerStep.summary.includes('Secret Refund Rules'),
    `trace step must name the invented citation: ${answerStep.summary}`,
  )
})

// ── No-graph path: runWorkflow with no saved workflow ────────────────────

test('grounding-complete: no-graph path — real citation stays grounded and the run row records the check', async () => {
  const billingId = await seedGroundedBase()
  llmFake.__setText('Billing is monthly.\n\nSource: Billing Policy')
  const agentId = await seedAgent(null, { documentIds: [billingId] })
  const result = await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'What is the billing cycle?' })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.grounded, true, JSON.stringify(result))
  assert.deepStrictEqual(result.citationCheck, { cited: ['Billing Policy'], invented: [] })
  assert.ok(
    (result.sources ?? []).some((source) => source.documentName === 'Billing Policy'),
    'returned sources must carry the retrieved document name',
  )
  const row = await runRow(agentId)
  assert.ok(row, 'a run row must be recorded')
  assert.strictEqual(row.grounded, true)
  assert.deepStrictEqual(row.citationCheck, { cited: ['Billing Policy'], invented: [] })
})

test('grounding-complete: no-graph path — invented citation is flagged grounded:false and recorded on the run', async () => {
  // PROOF the verification call is live: with the call removed, this
  // path returns `grounded: true` unconditionally, so the first
  // assertion fails.
  const billingId = await seedGroundedBase()
  llmFake.__setText('Refunds take thirty days.\n\nSource: Secret Refund Rules')
  const agentId = await seedAgent(null, { documentIds: [billingId] })
  const result = await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'What is the refund window?' })
  assert.strictEqual(result.ok, true, 'the answer is returned — it is flagged, not failed')
  assert.strictEqual(result.grounded, false, JSON.stringify(result))
  assert.deepStrictEqual(result.citationCheck, { cited: ['Secret Refund Rules'], invented: ['Secret Refund Rules'] })
  const row = await runRow(agentId)
  assert.ok(row, 'a run row must be recorded')
  assert.strictEqual(row.grounded, false)
  assert.deepStrictEqual(row.citationCheck, { cited: ['Secret Refund Rules'], invented: ['Secret Refund Rules'] })
})

test('grounding-complete: no-graph path — no-documents and no-relevant-chunks still refuse honestly', async () => {
  // Documents SELECTED for this agent but the knowledge base is empty:
  // the plain-words refusal, grounded false, and no citation check
  // (nothing was generated, so nothing is verified). Selection is the
  // promise of document answers — an agent with NO selection is a
  // plain LLM agent and answers without files (connected-agents
  // contract, merge-round reconciliation; covered in merge-honesty).
  const emptyAgentId = await seedAgent(null, { documentIds: ['doc-selected-but-missing'] })
  const empty = await runWorkflow({ db: dbFake.__db, userId: USER, agentId: emptyAgentId, input: 'What is the refund window?' })
  assert.strictEqual(empty.ok, true)
  assert.strictEqual(empty.output, NO_DOCUMENTS_MESSAGE)
  assert.strictEqual(empty.grounded, false)
  assert.strictEqual(empty.citationCheck, undefined)
  assert.strictEqual(llmFake.__calls().length, 0, 'the LLM must not be asked on an empty base')

  // Documents exist but none relevant: same honest refusal.
  await seedChunk('A completely unrelated chunk.', embeddingsFake.__basisVector(1), 'doc-unrelated')
  const unrelatedAgentId = await seedAgent(null, { documentIds: ['doc-unrelated'] })
  const unrelated = await runWorkflow({ db: dbFake.__db, userId: USER, agentId: unrelatedAgentId, input: 'What is the refund window?' })
  assert.strictEqual(unrelated.ok, true)
  assert.strictEqual(unrelated.output, NO_RELEVANT_DOCUMENTS_MESSAGE)
  assert.strictEqual(unrelated.grounded, false)
  assert.strictEqual(unrelated.citationCheck, undefined)
})

test('grounding-complete: node path — RAG with no documents still skips honestly (refusal unchanged)', async () => {
  const result = await runWorkflowNode({
    node: node('r', 'Retrieve Context', 'rag', { documentId: 'all' }),
    agent: null,
    userId: USER,
    input: 'What is the refund window?',
    runContext: {},
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.status, 'skipped')
  assert.ok(/No documents added yet/i.test(result.summary), `unexpected summary: ${result.summary}`)
})
