/**
 * Retry-completeness tests (eval-fix Lane 1, R2 + R1 check (c)).
 *
 * Mocked, no live provider calls: global.fetch is stubbed per test to
 * answer 503/400/200 per key, so the retry loops are exercised for
 * real. Key material below is all placeholder test fixtures — no real
 * key ever appears here.
 *
 * Unlike the other phase-3 cases this one does NOT use the canned LLM
 * fake: a retry test through the fake would prove nothing — the fake's
 * ok flag is global, so it cannot fail once and then succeed. It
 * installs a small require hook on top of tests/phase3/hooks.cjs so
 * '@/lib/llm' resolves to the REAL compiled module (out/src/lib/llm.js)
 * while every other '@/...' specifier still resolves through the hooks
 * (fake DB, fake JWT, compiled product code). It runs standalone AND
 * as a separate step of `npm run test:phase3` (the coordinator adds it
 * to the package.json chain, next to ffu-failover.cjs). It is
 * deliberately NOT listed in run.cjs: the suite's require hook maps
 * '@/lib/llm' to the canned fake, and nodeRunner/orchestrator bind
 * that fake at load time and are cached by earlier cases — so in one
 * shared process this file's real-llm override would arrive too late.
 * A fresh process is the honest fix.
 *
 * What is covered:
 * - (c) R1: a retried output is evaluated — the orchestrator's
 *   failure-path retry succeeds, and the retried output goes through
 *   the critic (an evaluation.created event exists for the run).
 * - (e) a transient failure retries and then succeeds (plain
 *   executor path, 503 → 503 → answer).
 * - (f) retries stop at the cap — an always-503 node is attempted
 *   exactly 1 + maxRetries times (fetch count proves it).
 * - (g) a non-retryable error is not retried (400 invalid model:
 *   exactly one fetch, no retry).
 * - (h) the plain runWorkflow path retries a transient provider
 *   failure (no-graph grounded answer: 503 → 503 → answer).
 * - Unit: decideRecovery / isRetryableError — the single reconciled
 *   cap (2), transient retries, non-retryable stops at once, the
 *   bare wrapper phrase alone is not retryable, fallback honoured.
 *
 * What is NOT covered here, honestly: live provider answers, and the
 * parallel / team retry paths (out of this lane's file set — see the
 * lane report: executeParallel and runTeamConversation were not
 * touched).
 */
'use strict'

const path = require('node:path')
const Module = require('node:module')

// The crypto secret must be set before any product module loads.
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

// Determinism: no env provider key may be present, or the env chain
// would answer (or fail) on a real key instead of the stubbed fetch.
for (const name of [
  'OPENROUTER_API_KEY',
  'NVIDIA_API_KEY',
  'HF_TOKEN',
  'MOONSHOT_API_KEY',
  'KIMI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'GROQ_API_KEY',
  'ANTHROPIC_API_KEY',
  'COHERE_API_KEY',
]) {
  delete process.env[name]
}

require('../hooks.cjs')

// Real LLM module, not the canned fake: the retry loops under test sit
// above chatCompletion, and only the real module turns stubbed 503s
// into the failure shapes the loops decide on.
const OUT_ROOT = path.join(__dirname, '..', 'out', 'src')
const REAL_LLM_PATH = path.join(OUT_ROOT, 'lib', 'llm.js')
const prevLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === '@/lib/llm') {
    return prevLoad.call(this, REAL_LLM_PATH, parent, isMain)
  }
  return prevLoad.apply(this, arguments)
}

const { test, run, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const { encrypt } = require('@/lib/crypto')
const evaluator = require('@/lib/orchestration/evaluator')
const { orchestrate } = require('@/lib/orchestration/orchestrator')
const { executeWorkflow } = require('@/lib/workflow/executor')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')

const USER = jwtFake.USER_A_ID

// Fixture key: recognisable, last-4 distinct, never real.
const GOOGLE_KEY = { provider: 'google', key: 'test-google-good-1111', model: 'gemini-3.5-flash-lite', source: 'stored' }

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function okResponse(text) {
  return jsonResponse(200, { choices: [{ message: { content: text } }] })
}

function errorResponse(status, message) {
  return jsonResponse(status, { error: { message } })
}

/**
 * Stub fetch with one behaviour per bearer key. `plan` maps a key value
 * (or '*' for any other key) to an array of steps; each step is either a
 * Response, an Error to throw, or a function (callIndex) => Response|Error.
 * Every call is recorded (url + key) so tests can count attempts per key.
 */
function stubFetch(plan) {
  const calls = []
  const counts = new Map()
  global.fetch = async (url, init) => {
    const auth = init?.headers?.Authorization || init?.headers?.['x-api-key'] || ''
    const key = String(auth).replace(/^Bearer\s+/, '')
    calls.push({ url: String(url), key })
    const n = (counts.get(key) ?? 0) + 1
    counts.set(key, n)
    const steps = plan[key] ?? plan['*']
    if (!steps) throw new Error(`fetch stub: no plan for key ending ${key.slice(-4)}`)
    const step = steps[Math.min(n - 1, steps.length - 1)]
    const resolved = typeof step === 'function' ? step(n) : step
    if (resolved instanceof Error) throw resolved
    return resolved
  }
  return {
    calls,
    callsFor(key) {
      return calls.filter((c) => c.key === key)
    },
  }
}

function passingEvaluationJson() {
  return JSON.stringify({
    accuracy: 0.9,
    relevance: 0.9,
    completeness: 0.9,
    groundedness: 0.9,
    feedback: ['looks good'],
  })
}

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  const e = { id, source, target }
  if (label) e.label = label
  return e
}

/** trigger → llm → output. */
function simpleGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

async function seedStoredKey() {
  await dbFake.__db.collection('api_keys').insertOne({
    userId: USER,
    provider: 'google',
    encryptedKey: encrypt(GOOGLE_KEY.key),
    keyPrefix: '1111',
    model: 'gemini-3.5-flash-lite',
    createdAt: new Date(),
  })
}

async function seedAgent(workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'Retries-complete agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
}

test('retries unit: the single reconciled cap is 2, and the task row cap no longer governs', async () => {
  assert.strictEqual(evaluator.DEFAULT_RETRY_POLICY.maxRetries, 2, 'the reconciled cap must be 2')
  // A task row claiming maxRetries 99 does not buy a third attempt:
  // decideRecovery enforces the policy cap, not the row's.
  const task = { retryCount: 2, maxRetries: 99 }
  const stopped = evaluator.decideRecovery(task, 'The model is overloaded (503)', evaluator.DEFAULT_RETRY_POLICY)
  assert.strictEqual(stopped.action, 'stop', `retryCount 2 must stop at the cap, got ${stopped.action}`)
  assert.ok(stopped.reason.includes('(2)'), `the stop reason must name the cap 2, got: ${stopped.reason}`)
  const under = evaluator.decideRecovery(
    { retryCount: 1, maxRetries: 99 },
    'The model is overloaded (503)',
    evaluator.DEFAULT_RETRY_POLICY,
  )
  assert.strictEqual(under.action, 'retry', `retryCount 1 must still retry, got ${under.action}`)
})

test('retries unit: transient errors retry, non-retryable errors stop at once', async () => {
  const policy = evaluator.DEFAULT_RETRY_POLICY
  assert.strictEqual(
    evaluator.isRetryableError('No inference provider answered: test-provider (503): The model is overloaded', policy),
    true,
    'a 503 overload must be retryable',
  )
  assert.strictEqual(evaluator.isRetryableError('Request timed out after 12000ms', policy), true, 'a timeout must be retryable')
  assert.strictEqual(
    evaluator.isRetryableError('No inference provider answered: test-provider (429): Rate limit exceeded', policy),
    true,
    'a 429 must be retryable',
  )
  assert.strictEqual(
    evaluator.isRetryableError('No inference provider answered: test-provider (401): Incorrect API key provided', policy),
    false,
    'a 401 dead key must not be retryable',
  )
  assert.strictEqual(
    evaluator.isRetryableError('No inference provider answered: test-provider (400): Invalid model: bad-model', policy),
    false,
    'a 400 invalid model must not be retryable',
  )
  assert.strictEqual(
    evaluator.isRetryableError('No inference provider answered: unknown', policy),
    false,
    'the bare wrapper phrase with no transient detail must not be retryable',
  )
  const nonRetryable = evaluator.decideRecovery(
    { retryCount: 0, maxRetries: 2 },
    'No inference provider answered: test-provider (401): Incorrect API key provided',
    policy,
  )
  assert.strictEqual(nonRetryable.action, 'stop', 'decideRecovery must stop a dead key at once')
  assert.ok(nonRetryable.reason.includes('Non-retryable'), `the stop reason must say why, got: ${nonRetryable.reason}`)
  const fallback = evaluator.decideRecovery(
    { retryCount: 0, maxRetries: 2 },
    'The model is overloaded (503)',
    { ...policy, fallbackModel: 'fallback-model-id' },
  )
  assert.strictEqual(fallback.action, 'fallback', 'a configured fallback model must be honoured')
  assert.strictEqual(fallback.fallbackModel, 'fallback-model-id')
})

test('retries (c): a retried output is evaluated by the critic', async () => {
  await seedStoredKey()
  const agentId = await seedAgent(simpleGraph(), { llmProvider: 'google' })
  // Call 1-2: the node's provider chain 503s twice (its own internal
  // retry is spent) → the node fails → the failure path retries once
  // (call 3: the answer) → the retried output is critic-evaluated
  // (call 4: the passing verdict).
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
      okResponse('RETRIED-ANSWER'),
      okResponse(passingEvaluationJson()),
    ],
  })
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `run did not complete: ${JSON.stringify(result)}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 4, `expected node-fail + retry + critic calls, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const row = await dbFake.__db.collection('workflow_runs').findOne({ agentId })
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.output, 'RETRIED-ANSWER', `the run output must be the retried answer, got: ${JSON.stringify(row.output)}`)
  const events = dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
  assert.ok(events.length >= 1, 'no evaluation.created event was recorded for the retried output')
  const evaluations = dbFake.__dump('agent_evaluations')
  assert.ok(evaluations.length >= 1, 'no agent_evaluations row was recorded for the retried output')
  assert.strictEqual(evaluations[0].passed, true, 'the retried output must pass its evaluation')
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('retries (e): a transient failure retries and then succeeds (executor path)', async () => {
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
      okResponse('ANSWER'),
      okResponse(passingEvaluationJson()),
    ],
  })
  const result = await executeWorkflow(simpleGraph(), 'Hello.', USER, {
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
    workflowRunId: 'run-retries-e',
    retryPolicy: { ...evaluator.DEFAULT_RETRY_POLICY, backoffMs: 0 },
  })
  assert.strictEqual(result.output, 'ANSWER', `the retried node must answer, got: ${JSON.stringify(result)}`)
  // Node attempt 1 (2 fetches: 503 + its internal retry) + attempt 2
  // (1 fetch: the answer) + the critic evaluation (1 fetch).
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 4, `expected 4 fetches, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const llmStep = result.trace.find((s) => s.nodeId === 'l')
  assert.ok(llmStep && llmStep.ok, 'the LLM step must be ok after the retry')
  assert.ok(llmStep.failures && llmStep.failures.length >= 1, 'the retried step must record its failed attempts')
  assert.ok(llmStep.evaluation && llmStep.evaluation.passed, 'the retried step must carry its passing evaluation')
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('retries (f): retries stop at the cap', async () => {
  const stub = stubFetch({
    '*': [errorResponse(503, 'The model is overloaded')],
  })
  const result = await executeWorkflow(simpleGraph(), 'Hello.', USER, {
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
    workflowRunId: 'run-retries-f',
    retryPolicy: { ...evaluator.DEFAULT_RETRY_POLICY, backoffMs: 0 },
  })
  // 1 initial attempt + maxRetries (2) retries, each spending 2 fetches
  // (503 + the provider chain's own internal retry) = 6 fetches. A
  // fourth node attempt would show as 8.
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 6, `expected 6 fetches (3 attempts), got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const llmStep = result.trace.find((s) => s.nodeId === 'l')
  assert.ok(llmStep && !llmStep.ok, 'the always-503 node must fail')
  assert.ok((llmStep.error ?? '').includes('503'), `the step error must name the 503, got: ${llmStep.error}`)
})

test('retries (g): a non-retryable error is not retried', async () => {
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [errorResponse(400, 'Invalid model: bad-model')],
  })
  const result = await executeWorkflow(simpleGraph(), 'Hello.', USER, {
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
    workflowRunId: 'run-retries-g',
    retryPolicy: { ...evaluator.DEFAULT_RETRY_POLICY, backoffMs: 0 },
  })
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 1, `a 400 must be tried exactly once, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const llmStep = result.trace.find((s) => s.nodeId === 'l')
  assert.ok(llmStep && !llmStep.ok, 'the bad-model node must fail')
  assert.ok((llmStep.error ?? '').includes('400'), `the step error must name the 400, got: ${llmStep.error}`)
})

test('retries (h): the plain runWorkflow path retries a transient provider failure', async () => {
  // No-graph grounded answer: the agent has no workflow, one grounded
  // chunk answers the question.
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'No-graph agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: 'doc-1',
    text: 'The refund window is seven days.',
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
      okResponse('GROUNDED-ANSWER'),
    ],
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: agentId.toHexString(),
    input: 'What is the refund window?',
    agentKey: GOOGLE_KEY,
  })
  assert.strictEqual(result.ok, true, `the retried run must succeed: ${JSON.stringify(result)}`)
  assert.strictEqual(result.output, 'GROUNDED-ANSWER', `the answer must come from the retry, got: ${result.output}`)
  // Answer attempt 1 (2 fetches) + the run-level retry (1 fetch) +
  // the critic evaluation of the answer (1 fetch, last step repeats).
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 4, `expected 4 fetches, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const events = dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
  assert.ok(events.length >= 1, 'the grounded answer must get an evaluation event')
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

if (require.main === module) {
  run()
}
