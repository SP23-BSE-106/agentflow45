/**
 * Critic-parallel tests (eval-fix R1 follow-up, Lane 1 — A9).
 *
 * Mocked, no live provider calls: global.fetch is stubbed per test and
 * routed by request content (critic preamble vs node name vs the
 * revision prompt), so each parallel branch can fail or succeed
 * independently whatever order the scheduler runs them in.
 *
 * Unlike the other phase-3 cases this one does NOT use the canned LLM
 * fake: cases (b)/(c) need a fail-then-succeed / fail-once provider,
 * which the fake cannot script (its ok flag is global). It installs a
 * small require hook on top of tests/phase3/hooks.cjs so '@/lib/llm'
 * resolves to the REAL compiled module (out/src/lib/llm.js) while every
 * other '@/...' specifier still resolves through the hooks (fake DB,
 * fake JWT, compiled product code). It runs standalone AND as a
 * separate step of `npm run test:phase3` (the coordinator adds it to
 * the package.json chain, next to retries-complete.cjs). It is
 * deliberately NOT listed in run.cjs: the suite's require hook maps
 * '@/lib/llm' to the canned fake, and nodeRunner/orchestrator cache it,
 * so in one shared process this file's real-llm override would arrive
 * too late (A4 precedent). A fresh process is the honest fix.
 *   node tests/phase3/cases/critic-parallel.cjs
 *
 * What is covered (A9 verification):
 * - (a) a parallel-branch llm node output gets an evaluation event
 *   with the default critic and no critic agent (two branches, two
 *   evaluations, evaluatorAgentId 'system').
 * - (b) a transient provider failure retries and then succeeds
 *   (503 → 503 → answer, then the critic verdict).
 * - (c) a non-retryable error stops at once (400: exactly one fetch,
 *   no evaluation, run fails honestly).
 * - (d) a retried output is re-evaluated (the evaluation row's
 *   targetTaskId is the retried node's task id).
 * - (e) a skipped branch node is never evaluated (a greet-role llm
 *   node contributes no call and no evaluation).
 * - (f) a reused completed task on resume is not re-evaluated (the
 *   run fails on another branch, resumes, and the completed branch
 *   fires no new call and no new evaluation).
 *
 * What is NOT covered here, honestly: live provider answers, and the
 * team / item-executor paths (other lanes' file sets).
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
const { encrypt } = require('@/lib/crypto')
const { orchestrate, resumeRun } = require('@/lib/orchestration/orchestrator')

const USER = jwtFake.USER_A_ID

// Fixture key: recognisable, last-4 distinct, never real.
const GOOGLE_KEY = { provider: 'google', key: 'test-google-good-1111', model: 'gemini-3.5-flash-lite', source: 'stored' }

/** The critic's system-prompt preamble (the same marker the phase-3 fake uses). */
const CRITIC_MARKER = 'You are a critic / fact-checker agent'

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

function passingEvaluationJson() {
  return JSON.stringify({
    accuracy: 0.9,
    relevance: 0.9,
    completeness: 0.9,
    groundedness: 0.9,
    feedback: ['looks good'],
  })
}

/**
 * Stub fetch with one behaviour per request shape. `plan` is an
 * ordered list of [matcher(body) => boolean, steps]; the first
 * matching entry answers, consuming its steps in order (the last step
 * repeats, so a route that is called more often than planned still
 * answers instead of throwing). Steps must be factories returning a
 * FRESH Response per call: a Response body can be consumed only once,
 * and parallel branches fire concurrent critic calls that would
 * otherwise share one body (the second read fails and the evaluation
 * records inconclusive instead of a verdict). Every call is recorded with its body
 * so tests can count attempts per route and inspect what was
 * evaluated. Matchers must be ordered critic-first: the critic's
 * prompt carries the evaluated output, which could name a node.
 */
function stubFetch(plan) {
  const calls = []
  const counts = new Map()
  global.fetch = async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url: String(url), body })
    const idx = plan.findIndex(([match]) => match(body))
    if (idx === -1) throw new Error(`fetch stub: no plan for body: ${body.slice(0, 200)}`)
    const n = (counts.get(idx) ?? 0) + 1
    counts.set(idx, n)
    const steps = plan[idx][1]
    const step = steps[Math.min(n - 1, steps.length - 1)]
    const resolved = typeof step === 'function' ? step(n) : step
    if (resolved instanceof Error) throw resolved
    return resolved
  }
  return {
    calls,
    criticCalls() {
      return calls.filter((c) => c.body.includes(CRITIC_MARKER))
    },
  }
}

const isCritic = (body) => body.includes(CRITIC_MARKER)
// The node prompt rides inside a JSON request body, so its quotes
// arrive backslash-escaped: `Current node: \"AI step\" (llm)`. Match
// that escaped form, not the bare prompt text.
const isNode = (name) => (body) => body.includes(`Current node: \\"${name}\\"`)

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

/** trigger → two independent llm branches → one output. */
function twoBranchGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('a', 'Branch A', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('b', 'Branch B', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'a'), edge('e2', 't', 'b'), edge('e3', 'a', 'o'), edge('e4', 'b', 'o')],
  }
}

/** trigger → greet-role llm (skipped on a normal run) → llm → output. */
function greetGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('g', 'Greet', 'llm', { role: 'greet' }),
      node('l', 'AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'g'), edge('e2', 'g', 'l'), edge('e3', 'l', 'o')],
  }
}

/**
 * trigger → 'Good step' llm → output, plus an independent 'Bad step'
 * llm branch that always fails. The run fails on the bad branch while
 * the good branch completes — so the run can be resumed, and the
 * resumed entry must reuse (not re-execute, not re-evaluate) the good
 * branch while the bad branch re-fails.
 */
function resumeGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('g', 'Good step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('b', 'Bad step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'g'), edge('e2', 't', 'b'), edge('e3', 'g', 'o')],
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
    name: 'Critic-parallel agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
}

function evaluations() {
  return dbFake.__dump('agent_evaluations')
}

function evaluationEvents() {
  return dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
}

test('critic-parallel (a): parallel-branch outputs get an evaluation event with the default critic', async () => {
  await seedStoredKey()
  // No agent with role 'critic' / 'fact_checker' exists for this user
  // — the pre-fix code ran parallel branches with no evaluation at all.
  const agentId = await seedAgent(twoBranchGraph(), { llmProvider: 'google' })
  const stub = stubFetch([
    [isCritic, [() => okResponse(passingEvaluationJson())]],
    [isNode('Branch A'), [() => okResponse('ANSWER-A')]],
    [isNode('Branch B'), [() => okResponse('ANSWER-B')]],
    [() => true, [new Error('fetch stub: unexpected non-node, non-critic call')]],
  ])
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'parallel',
  })
  assert.strictEqual(result.status, 'completed', `parallel run did not complete: ${JSON.stringify(result)}`)
  // Two node answers + two critic verdicts, one per branch.
  assert.strictEqual(stub.calls.length, 4, `expected 2 answers + 2 verdicts, got ${stub.calls.length}`)
  assert.strictEqual(stub.criticCalls().length, 2, `expected 2 critic calls, got ${stub.criticCalls().length}`)
  assert.strictEqual(evaluations().length, 2, `expected 2 evaluations, got ${evaluations().length}`)
  assert.ok(
    evaluations().every((e) => e.evaluatorAgentId === 'system'),
    `the default critic must record evaluatorAgentId 'system', got ${JSON.stringify(evaluations().map((e) => e.evaluatorAgentId))}`,
  )
  assert.ok(evaluations().every((e) => e.passed === true), 'both branch verdicts must pass')
  assert.strictEqual(evaluationEvents().length, 2, `expected 2 evaluation.created events, got ${evaluationEvents().length}`)
  // Each evaluation belongs to its own branch's task row.
  const taskIds = (await dbFake.__db.collection('agent_tasks').find({ workflowRunId: result.runId }).toArray())
    .filter((row) => row.title === 'Branch A' || row.title === 'Branch B')
    .map((row) => String(row._id))
    .sort()
  assert.deepStrictEqual(
    evaluations().map((e) => e.targetTaskId).sort(),
    taskIds,
    `evaluations must target the two branch task ids, got ${JSON.stringify(evaluations().map((e) => e.targetTaskId))}`,
  )
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-parallel (b): a transient provider failure retries and then succeeds', async () => {
  await seedStoredKey()
  const agentId = await seedAgent(simpleGraph(), { llmProvider: 'google' })
  // Node attempt: 503 + the provider chain's own internal 503 retry
  // → the node fails → recovery RE-EXECUTES the node (same prompt,
  // connected-agents honesty fix) → the answer → the critic verdict.
  const stub = stubFetch([
    [isCritic, [() => okResponse(passingEvaluationJson())]],
    [isNode('AI step'), [() => errorResponse(503, 'The model is overloaded'), () => errorResponse(503, 'The model is overloaded'), () => okResponse('RETRIED-ANSWER')]],
    [() => true, [new Error('fetch stub: unexpected non-node, non-critic call')]],
  ])
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'parallel',
  })
  assert.strictEqual(result.status, 'completed', `retried parallel run did not complete: ${JSON.stringify(result)}`)
  assert.strictEqual(result.output, 'RETRIED-ANSWER', `the run output must be the retried answer, got: ${JSON.stringify(result.output)}`)
  assert.strictEqual(stub.calls.length, 4, `expected node-fail (2) + retry + critic, got ${stub.calls.length}`)
  assert.strictEqual(stub.criticCalls().length, 1, `expected 1 critic call, got ${stub.criticCalls().length}`)
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-parallel (c): a non-retryable error stops at once', async () => {
  await seedStoredKey()
  const agentId = await seedAgent(simpleGraph(), { llmProvider: 'google' })
  const stub = stubFetch([
    [isCritic, [() => okResponse(passingEvaluationJson())]],
    [isNode('AI step'), [() => errorResponse(400, 'Invalid model: bad-model')]],
    [() => true, [new Error('fetch stub: a 400 must never be retried')]],
  ])
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'parallel',
  })
  assert.strictEqual(result.status, 'failed', `a 400 run must fail honestly, got: ${JSON.stringify(result)}`)
  assert.ok(result.tasksFailed >= 1, `the failed node must count, got tasksFailed ${result.tasksFailed}`)
  // A 400 is tried exactly once: no provider-internal retry, no loop retry.
  assert.strictEqual(stub.calls.length, 1, `a 400 must be tried exactly once, got ${stub.calls.length}`)
  assert.strictEqual(stub.criticCalls().length, 0, 'a failed node must not be evaluated')
  assert.strictEqual(evaluations().length, 0, 'a failed node must record no evaluation')
  assert.strictEqual(evaluationEvents().length, 0, 'a failed node must record no evaluation event')
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-parallel (d): a retried output is re-evaluated', async () => {
  await seedStoredKey()
  const agentId = await seedAgent(simpleGraph(), { llmProvider: 'google' })
  const stub = stubFetch([
    [isCritic, [() => okResponse(passingEvaluationJson())]],
    [isNode('AI step'), [() => errorResponse(503, 'The model is overloaded'), () => errorResponse(503, 'The model is overloaded'), () => okResponse('RETRIED-ANSWER-D')]],
    [() => true, [new Error('fetch stub: unexpected non-node, non-critic call')]],
  ])
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'parallel',
  })
  assert.strictEqual(result.status, 'completed', `retried parallel run did not complete: ${JSON.stringify(result)}`)
  assert.strictEqual(result.output, 'RETRIED-ANSWER-D', `the run output must be the retried answer, got: ${JSON.stringify(result.output)}`)
  assert.strictEqual(stub.calls.length, 4, `expected node-fail (2) + retry + critic, got ${stub.calls.length}`)
  assert.strictEqual(evaluations().length, 1, `expected exactly 1 evaluation (the retried output), got ${evaluations().length}`)
  assert.strictEqual(evaluations()[0].passed, true, 'the retried output must pass its evaluation')
  assert.strictEqual(evaluationEvents().length, 1, 'the retried output must record an evaluation.created event')
  // The evaluation belongs to the retried node's own task row — the
  // retried output was judged, not some other step's.
  const taskRow = await dbFake.__db.collection('agent_tasks').findOne({ workflowRunId: result.runId, title: 'AI step' })
  assert.ok(taskRow, 'no agent_tasks row for the AI step')
  assert.strictEqual(evaluations()[0].targetTaskId, String(taskRow._id), 'the evaluation must target the retried node task')
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-parallel (e): a skipped branch node is never evaluated', async () => {
  await seedStoredKey()
  const agentId = await seedAgent(greetGraph(), { llmProvider: 'google' })
  const stub = stubFetch([
    [isCritic, [() => okResponse(passingEvaluationJson())]],
    [isNode('AI step'), [() => okResponse('PARALLEL-ANSWER')]],
    [() => true, [new Error('fetch stub: the skipped greet node must make no call')]],
  ])
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'parallel',
  })
  assert.strictEqual(result.status, 'completed', `run did not complete: ${JSON.stringify(result)}`)
  // Exactly two model calls: the AI step's answer + its critic verdict.
  // The skipped greet node contributes no call and no evaluation.
  assert.strictEqual(stub.calls.length, 2, `expected answer + critic calls, got ${stub.calls.length}`)
  assert.strictEqual(stub.criticCalls().length, 1, `expected exactly 1 critic call, got ${stub.criticCalls().length}`)
  assert.ok(
    stub.criticCalls()[0].body.includes('PARALLEL-ANSWER'),
    'the one critic call must evaluate the AI step output, not the greet echo',
  )
  assert.strictEqual(evaluations().length, 1, `expected exactly 1 evaluation (the AI step), got ${evaluations().length}`)
  assert.strictEqual(evaluationEvents().length, 1, `expected exactly 1 evaluation.created event, got ${evaluationEvents().length}`)
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-parallel (f): a reused completed task on resume is not re-evaluated', async () => {
  await seedStoredKey()
  const agentId = await seedAgent(resumeGraph(), { llmProvider: 'google' })
  const stub = stubFetch([
    [isCritic, [() => okResponse(passingEvaluationJson())]],
    [isNode('Good step'), [() => okResponse('GOOD-ANSWER')]],
    [isNode('Bad step'), [() => errorResponse(400, 'Invalid model: bad-model')]],
    [() => true, [new Error('fetch stub: unexpected non-node, non-critic call')]],
  ])
  const first = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'parallel',
  })
  // The good branch completes (and is evaluated); the bad branch 400s,
  // so the run fails and can be resumed.
  assert.strictEqual(first.status, 'failed', `the first entry must fail on the bad branch, got: ${JSON.stringify(first)}`)
  assert.strictEqual(stub.calls.length, 3, `expected good answer + verdict + bad 400, got ${stub.calls.length}`)
  assert.strictEqual(evaluations().length, 1, `expected 1 evaluation after the first entry, got ${evaluations().length}`)
  assert.strictEqual(evaluationEvents().length, 1, 'expected 1 evaluation event after the first entry')

  const second = await resumeRun({ runId: first.runId, userId: USER })
  // The resumed entry re-fails on the bad branch — but the completed
  // good branch is reused: no new call, no new evaluation for it.
  assert.strictEqual(second.status, 'failed', `the resumed run must still fail on the bad branch, got: ${JSON.stringify(second)}`)
  assert.strictEqual(stub.calls.length, 4, `expected exactly one new call (the bad branch re-fail), got ${stub.calls.length}`)
  assert.strictEqual(stub.criticCalls().length, 1, `the resumed entry must add no critic call, got ${stub.criticCalls().length}`)
  assert.strictEqual(evaluations().length, 1, `the resumed entry must add no evaluation, got ${evaluations().length}`)
  assert.strictEqual(evaluationEvents().length, 1, 'the resumed entry must add no evaluation event')
  const counts = {}
  for (const row of await dbFake.__db.collection('agent_tasks').find({ workflowRunId: first.runId }).toArray()) {
    counts[row.title] = (counts[row.title] || 0) + 1
  }
  assert.strictEqual(counts['Good step'], 1, `the completed good step has ${counts['Good step']} task rows, not 1`)
  assert.ok(!JSON.stringify(second).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

if (require.main === module) {
  run()
}
