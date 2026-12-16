/**
 * Critic on the item-executor branch (R1 remainder, eval-fix Lane 3 — A11).
 *
 * Mocked, no live provider calls: global.fetch is stubbed per test to
 * answer 503/400/200 per key, so the attempt loop and the critic are
 * exercised for real. Key material below is all placeholder test
 * fixtures — no real key ever appears here.
 *
 * Like retries-complete.cjs (A4 precedent) this file does NOT use the
 * canned LLM fake: a retry test through the fake would prove nothing —
 * the fake's ok flag is global, so it cannot fail once and then
 * succeed. It installs a small require hook on top of
 * tests/phase3/hooks.cjs so '@/lib/llm' resolves to the REAL compiled
 * module (out/src/lib/llm.js) while every other '@/...' specifier
 * still resolves through the hooks (fake DB, fake JWT, compiled
 * product code). It runs standalone AND as a separate step of
 * `npm run test:phase3` (the coordinator adds it to the package.json
 * chain, next to retries-complete.cjs). It is deliberately NOT listed
 * in run.cjs: the suite's require hook maps '@/lib/llm' to the canned
 * fake, and nodeRunner/itemExecutor bind that fake at load time and
 * are cached by earlier cases — so in one shared process this file's
 * real-llm override would arrive too late. A fresh process is the
 * honest fix.
 *
 * What is covered (A11 verification):
 * - (a) a transient provider failure retries and then succeeds.
 * - (b) a non-retryable error stops at once (exactly one fetch).
 * - (c) an llm node output gets an evaluation event recorded, and the
 *   verdict rides on the NodeItemResult.
 * - (d) a skipped node and a pinned node are never evaluated.
 * - (e) retries stop at the single cap (unset maxTries → 3 attempts).
 * - (f) a user-set maxTries: 1 still means 1 attempt.
 *
 * What is NOT covered here, honestly: live provider answers; the
 * fallback-model swap is wired but inert (DEFAULT_RETRY_POLICY
 * configures no fallbackModel — see the unit pin below); the
 * runWorkflow trace mapping does not yet carry NodeItemResult
 * evaluation into TraceStep (runWorkflow.ts is outside this lane's
 * file set — one-line coordinator merge note in the lane report).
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
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')
const evaluator = require('@/lib/orchestration/evaluator')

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

/** trigger → llm → output. No maxTries set: the bound is the policy. */
function simpleGraph(llmConfig = {}) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'AI step', 'llm', { systemPrompt: 'Answer briefly.', ...llmConfig }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

function evaluationEvents() {
  return dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
}

test('critic-item-executor unit: the fallback model is not configured, so the swap is wired but inert', async () => {
  assert.strictEqual(
    evaluator.DEFAULT_RETRY_POLICY.fallbackModel,
    undefined,
    'no fallback model is configured on the default policy — the item-executor swap must stay inert, not invent one',
  )
  assert.strictEqual(evaluator.DEFAULT_RETRY_POLICY.maxRetries, 2, 'the single reconciled cap must be 2')
})

test('critic-item-executor (a): a transient provider failure retries and then succeeds', async () => {
  // Attempt 1: the provider chain 503s (2 fetches: 503 + its own
  // internal retry) → retryable → backoff → attempt 2 answers.
  // The critic then evaluates the retried output (1 fetch).
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
      okResponse('ITEM-ANSWER'),
      okResponse(passingEvaluationJson()),
    ],
  })
  const result = await executeWorkflowItems(simpleGraph(), [itemFromText('Hello.')], {
    userId: USER,
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 4, `expected 4 fetches (fail + retry + critic), got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const llmStep = result.nodeResults.find((r) => r.nodeId === 'l')
  assert.ok(llmStep && llmStep.ok, 'the LLM step must be ok after the retry')
  assert.ok(llmStep.failures && llmStep.failures.length >= 1, 'the retried step must record its failed attempts')
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-item-executor (b): a non-retryable error stops at once', async () => {
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [errorResponse(400, 'Invalid model: bad-model')],
  })
  const result = await executeWorkflowItems(simpleGraph(), [itemFromText('Hello.')], {
    userId: USER,
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.status, 'error', `a bad-model node must fail the run, got: ${result.status}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 1, `a 400 must be tried exactly once, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const llmStep = result.nodeResults.find((r) => r.nodeId === 'l')
  assert.ok(llmStep && !llmStep.ok, 'the bad-model step must fail')
  assert.ok((llmStep.error ?? '').includes('400'), `the step error must name the 400, got: ${llmStep.error}`)
  assert.strictEqual(evaluationEvents().length, 0, 'a failed node must not be evaluated')
  assert.ok(!llmStep.evaluation, 'a failed step must carry no evaluation')
})

test('critic-item-executor (c): an llm node output gets an evaluation event recorded', async () => {
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [okResponse('ITEM-ANSWER'), okResponse(passingEvaluationJson())],
  })
  const result = await executeWorkflowItems(simpleGraph(), [itemFromText('Hello.')], {
    userId: USER,
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 2, `expected node + critic fetches, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const events = evaluationEvents()
  assert.strictEqual(events.length, 1, `expected exactly one evaluation.created event, got ${events.length}`)
  assert.strictEqual(events[0].taskId, 'node:l', `the event must name the node, got: ${events[0].taskId}`)
  const evaluations = dbFake.__dump('agent_evaluations')
  assert.strictEqual(evaluations.length, 1, `expected exactly one agent_evaluations row, got ${evaluations.length}`)
  assert.strictEqual(evaluations[0].evaluatorAgentId, 'system', `the default critic must record 'system', got ${evaluations[0].evaluatorAgentId}`)
  assert.strictEqual(evaluations[0].passed, true, 'the passing verdict must be recorded as passed')
  const llmStep = result.nodeResults.find((r) => r.nodeId === 'l')
  assert.ok(llmStep && llmStep.evaluation, 'the verdict must ride on the NodeItemResult')
  assert.strictEqual(llmStep.evaluation.passed, true, 'the node result must carry the passing verdict')
  assert.strictEqual(llmStep.evaluation.overallScore, 0.9, `the node result must carry the score, got: ${llmStep.evaluation.overallScore}`)
})

test('critic-item-executor (d): a skipped node is never evaluated', async () => {
  // A greet-role LLM node on a non-opening run is skipped by the
  // dispatcher (ok:true, status 'skipped', no LLM call): its state is
  // the input echo, not generated content. The answer node after it
  // is evaluated — exactly one evaluation, for the answer node only.
  const graph = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('g', 'Greet', 'llm', { role: 'greet' }),
      node('a', 'AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'g'), edge('e2', 'g', 'a'), edge('e3', 'a', 'o')],
  }
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [okResponse('ITEM-ANSWER'), okResponse(passingEvaluationJson())],
  })
  const result = await executeWorkflowItems(graph, [itemFromText('Hello.')], {
    userId: USER,
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 2, `expected answer + critic fetches only, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const greetStep = result.nodeResults.find((r) => r.nodeId === 'g')
  assert.ok(greetStep && greetStep.ok, 'the greet step must settle ok')
  assert.strictEqual(greetStep.status, 'skipped', `the greet step must be skipped, got: ${greetStep.status}`)
  assert.ok(!greetStep.evaluation, 'the skipped greet step must carry no evaluation')
  const events = evaluationEvents()
  assert.strictEqual(events.length, 1, `expected exactly one evaluation (the answer node), got ${events.length}`)
  assert.strictEqual(events[0].taskId, 'node:a', `the evaluation must be for the answer node, got: ${events[0].taskId}`)
  const answerStep = result.nodeResults.find((r) => r.nodeId === 'a')
  assert.ok(answerStep && answerStep.evaluation && answerStep.evaluation.passed, 'the answer step must carry its passing evaluation')
})

test('critic-item-executor (d): a pinned node is never evaluated', async () => {
  // Pinning freezes the output: the llm node never executes, so its
  // output is not generated content and no critic call is made.
  const graph = simpleGraph()
  graph.pinData = { l: [itemFromText('PINNED-ANSWER')] }
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [okResponse('SHOULD-NOT-BE-CALLED')],
  })
  const result = await executeWorkflowItems(graph, [itemFromText('Hello.')], {
    userId: USER,
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.status, 'success', `pinned run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 0, `a pinned node must make no LLM call, got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  assert.strictEqual(evaluationEvents().length, 0, 'a pinned node must not be evaluated')
  const llmStep = result.nodeResults.find((r) => r.nodeId === 'l')
  assert.ok(llmStep && llmStep.ok, 'the pinned step must settle ok')
  assert.ok(!llmStep.evaluation, 'the pinned step must carry no evaluation')
  assert.ok(JSON.stringify(result.nodeResults).includes('PINNED-ANSWER'), 'the pinned output must flow through')
})

test('critic-item-executor (e): retries stop at the single cap (unset maxTries → 3 attempts)', async () => {
  const stub = stubFetch({
    '*': [errorResponse(503, 'The model is overloaded')],
  })
  const result = await executeWorkflowItems(simpleGraph(), [itemFromText('Hello.')], {
    userId: USER,
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
  })
  // 1 initial attempt + maxRetries (2) retries, each spending 2 fetches
  // (503 + the provider chain's own internal retry) = 6 fetches. A
  // fourth node attempt would show as 8.
  assert.strictEqual(result.status, 'error', `an always-503 node must fail the run, got: ${result.status}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 6, `expected 6 fetches (3 attempts), got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const llmStep = result.nodeResults.find((r) => r.nodeId === 'l')
  assert.ok(llmStep && !llmStep.ok, 'the always-503 step must fail')
  assert.ok((llmStep.error ?? '').includes('503'), `the step error must name the 503, got: ${llmStep.error}`)
  assert.strictEqual(evaluationEvents().length, 0, 'a failed node must not be evaluated')
})

test('critic-item-executor (f): a user-set maxTries: 1 still means 1 attempt', async () => {
  const stub = stubFetch({
    '*': [errorResponse(503, 'The model is overloaded')],
  })
  const result = await executeWorkflowItems(simpleGraph({ maxTries: 1 }), [itemFromText('Hello.')], {
    userId: USER,
    agentKeys: [GOOGLE_KEY],
    deadKeys: new Set(),
  })
  // One attempt only: 2 fetches (503 + the provider chain's own
  // internal retry). A second attempt would show as 4.
  assert.strictEqual(result.status, 'error', `the maxTries:1 node must fail the run, got: ${result.status}`)
  assert.strictEqual(stub.callsFor(GOOGLE_KEY.key).length, 2, `maxTries:1 must be tried exactly once (2 fetches), got ${stub.callsFor(GOOGLE_KEY.key).length}`)
  const llmStep = result.nodeResults.find((r) => r.nodeId === 'l')
  assert.ok(llmStep && !llmStep.ok, 'the maxTries:1 step must fail')
})

if (require.main === module) {
  run()
}
