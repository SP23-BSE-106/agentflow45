/**
 * Run step summary — read side (Lane B, contract S2 + S3).
 *
 * Fixed behaviour under test:
 * - GET /api/agents/runs returns the stored steps in order, with what
 *   each step did, how long it took, and the failure reason of a failed
 *   step. Old rows without step data return `steps: []`, never an error.
 * - A run-summary question to POST /api/rag/chat loads the caller's own
 *   recent exec runs WITH steps as a second context block, so the LLM can
 *   summarise what each step did instead of refusing with "no
 *   information". The canned LLM fake records the system prompt, so the
 *   cases assert on what the model was actually given.
 * - Ordinary document questions still answer from documents only, and
 *   the grounded refusals (no documents / no relevant documents) still
 *   fire when nothing — documents or runs — answers the question.
 * - Runs are never leaked across users in either direction.
 *
 * Runs standalone (`node tests/phase3/cases/run-step-summary-read.cjs`)
 * and via run.cjs (the coordinator registers this file at merge).
 * No live provider calls: the LLM and embeddings are the phase-3 fakes.
 * No key material appears anywhere below (step failures carry last-4
 * only, per FFU B-M4; the fixture reason names no key).
 */
'use strict'

// The crypto secret must be set before any product module loads.
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const { test, run, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const agentRuns = require('@/app/api/agents/runs/handler')
const chat = require('@/app/api/rag/chat/handler')

async function seedRun(overrides = {}) {
  const db = dbFake.__db
  const doc = {
    userId: jwtFake.USER_A_ID,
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
  const result = await db.collection('workflow_runs').insertOne(doc)
  return result.insertedId
}

async function seedChunk(text, vector, documentId = 'doc-1') {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: jwtFake.USER_A_ID,
    documentId,
    text,
    chunkIndex: 0,
    embedding: vector,
  })
}

function lastLlmSystem() {
  const calls = llmFake.__calls()
  assert.ok(calls.length > 0, 'expected the LLM to be called')
  return calls[calls.length - 1].system
}

test('rss-read: GET returns stored steps in order, with durations and failure reasons', async () => {
  await seedRun({
    status: 'failed',
    createdAt: new Date('2026-11-25T10:00:00.000Z'),
    steps: [
      { name: 'Fetch documents', type: 'rag', status: 'ok', summary: 'Found 3 passages.', durationMs: 120 },
      { name: 'Answer', type: 'llm', status: 'failed', summary: 'No answer produced.', durationMs: 150, error: 'Provider rejected the request (key ending 1234).' },
      { name: 'Notify', type: 'http', status: 'skipped', summary: 'Skipped after failure.', durationMs: 0 },
    ],
  })
  jwtFake.__setToken('tok-user-a')
  const res = await agentRuns.GET(req('http://localhost:3000/api/agents/runs', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.runs.length, 1, JSON.stringify(body))
  const steps = body.runs[0].steps
  assert.strictEqual(steps.length, 3, JSON.stringify(steps))
  assert.deepStrictEqual(
    steps.map((s) => s.name),
    ['Fetch documents', 'Answer', 'Notify'],
    'steps must come back in stored order',
  )
  assert.strictEqual(steps[0].status, 'ok')
  assert.strictEqual(steps[0].summary, 'Found 3 passages.')
  assert.strictEqual(steps[0].durationMs, 120)
  assert.strictEqual(steps[1].status, 'failed')
  assert.ok(
    String(steps[1].error).includes('Provider rejected the request'),
    `failed step must keep its reason: ${JSON.stringify(steps[1])}`,
  )
  assert.strictEqual(steps[2].status, 'skipped')
})

test('rss-read: GET normalises the executor trace shape too', async () => {
  await seedRun({
    steps: [
      { nodeId: 'n1', name: 'Fetch documents', type: 'rag', ok: true, durationMs: 90, summary: 'Found 2 passages.' },
      { nodeId: 'n2', name: 'Answer', type: 'llm', ok: false, durationMs: 40, summary: 'Failed.', error: 'Timed out.' },
    ],
  })
  jwtFake.__setToken('tok-user-a')
  const res = await agentRuns.GET(req('http://localhost:3000/api/agents/runs', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  const steps = body.runs[0].steps
  assert.strictEqual(steps.length, 2, JSON.stringify(steps))
  assert.strictEqual(steps[0].status, 'ok')
  assert.strictEqual(steps[1].status, 'failed')
  assert.strictEqual(steps[1].error, 'Timed out.')
})

test('rss-read: GET returns empty steps for old rows without error', async () => {
  await seedRun({ agentName: 'Old agent' })
  jwtFake.__setToken('tok-user-a')
  const res = await agentRuns.GET(req('http://localhost:3000/api/agents/runs', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.runs.length, 1, JSON.stringify(body))
  assert.deepStrictEqual(body.runs[0].steps, [], 'old rows must return steps as an empty array')
})

test('rss-read: GET never returns another user\'s runs or steps', async () => {
  await seedRun({
    userId: jwtFake.USER_B_ID,
    steps: [{ name: 'Secret step', type: 'llm', status: 'ok', summary: 'Not yours.', durationMs: 1 }],
  })
  await seedRun({ agentName: 'Mine' })
  jwtFake.__setToken('tok-user-a')
  const res = await agentRuns.GET(req('http://localhost:3000/api/agents/runs', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.runs.length, 1, JSON.stringify(body))
  assert.strictEqual(body.runs[0].agentName, 'Mine')
  assert.deepStrictEqual(body.runs[0].steps, [])
})

test('rss-read: chat run-summary question gets step context, no refusal', async () => {
  await seedRun({
    status: 'success',
    steps: [
      { name: 'Fetch documents', type: 'rag', status: 'ok', summary: 'Found 3 passages about refunds.', durationMs: 120 },
      { name: 'Answer', type: 'llm', status: 'ok', summary: 'Drafted the refund answer.', durationMs: 150 },
      { name: 'Notify', type: 'http', status: 'failed', summary: 'Webhook did not respond.', durationMs: 30, error: 'Webhook timed out.' },
    ],
  })
  jwtFake.__setToken('tok-user-a')
  // Empty knowledge base on purpose: the run record alone must answer.
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', {
      body: { question: 'Summarise my last run — what did each step do?' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, true, JSON.stringify(body))
  assert.ok(!/no information/i.test(body.answer), `run-summary answer refused: ${JSON.stringify(body)}`)
  assert.strictEqual(body.debugInfo.runsUsed, 1, JSON.stringify(body.debugInfo))
  assert.strictEqual(body.debugInfo.stepsUsed, 3, JSON.stringify(body.debugInfo))
  const system = lastLlmSystem()
  assert.ok(system.includes('WORKFLOW RUN CONTEXT'), 'LLM system prompt must carry the run block')
  for (const needle of ['Fetch documents', 'Answer', 'Notify', 'Found 3 passages about refunds', 'Webhook timed out']) {
    assert.ok(system.includes(needle), `run block must name "${needle}": ${system}`)
  }
})

test('rss-read: ordinary document question still answers from docs only', async () => {
  await seedChunk('The refund policy allows returns within 30 days.', embeddingsFake.__basisVector(0))
  await seedRun({
    steps: [{ name: 'Fetch documents', type: 'rag', status: 'ok', summary: 'Found 3 passages.', durationMs: 120 }],
  })
  jwtFake.__setToken('tok-user-a')
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', {
      body: { question: 'What is the refund policy?' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, true, JSON.stringify(body))
  assert.ok(body.sources.length > 0, JSON.stringify(body))
  const system = lastLlmSystem()
  assert.ok(!system.includes('WORKFLOW RUN CONTEXT'), 'a document question must not load run context')
  assert.ok(system.includes('refund policy'), 'a document question must still see its chunks')
})

test('rss-read: run-summary question with no stored steps still refuses honestly', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', {
      body: { question: 'Summarise my last run — what did each step do?' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, false, JSON.stringify(body))
  assert.ok(/No documents have been added/i.test(body.answer), `expected the no-documents refusal: ${JSON.stringify(body)}`)
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call on a refusal')
})

test('rss-read: run-summary question with irrelevant docs still refuses', async () => {
  await seedChunk('A completely unrelated chunk.', embeddingsFake.__basisVector(1))
  jwtFake.__setToken('tok-user-a')
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', {
      body: { question: 'Summarise my last run — what did each step do?' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, false, JSON.stringify(body))
  assert.ok(/do not contain an answer/i.test(body.answer), `expected the no-relevant-documents refusal: ${JSON.stringify(body)}`)
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call on a refusal')
})

test('rss-read: a question that merely mentions running a workflow does not load run context', async () => {
  await seedRun({
    steps: [{ name: 'Fetch documents', type: 'rag', status: 'ok', summary: 'Found 3 passages.', durationMs: 120 }],
  })
  jwtFake.__setToken('tok-user-a')
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', {
      body: { question: 'How do I run the onboarding workflow?' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, false, JSON.stringify(body))
  assert.ok(/No documents have been added/i.test(body.answer), `a how-to question must take the document path: ${JSON.stringify(body)}`)
  assert.strictEqual(llmFake.__calls().length, 0, 'no run context, no LLM call on a refusal')
})

if (require.main === module) {
  run()
}
