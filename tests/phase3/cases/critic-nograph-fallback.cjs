/**
 * No-graph fallback-model tests (eval-fix R1 follow-up, Lane 4, A12).
 *
 * Mocked, no live provider calls: global.fetch is stubbed per test to
 * answer 503/400/200 per key, so the no-graph retry loop's model
 * selection is exercised for real. Key material below is all
 * placeholder test fixtures — no real key ever appears here.
 *
 * Unlike the other phase-3 cases this one does NOT use the canned LLM
 * fake: a fallback test through the fake would prove nothing — the
 * fake's ok flag is global, so it cannot fail once and then succeed,
 * and it records no model per call. It installs a small require hook
 * on top of tests/phase3/hooks.cjs so '@/lib/llm' resolves to the REAL
 * compiled module (out/src/lib/llm.js) while every other '@/...'
 * specifier still resolves through the hooks (fake DB, fake JWT,
 * compiled product code). It runs standalone AND as a separate step
 * of `npm run test:phase3` (the coordinator adds it to the
 * package.json chain, next to ffu-failover.cjs and
 * retries-complete.cjs). It is deliberately NOT listed in run.cjs:
 * the suite's require hook maps '@/lib/llm' to the canned fake, and
 * nodeRunner/orchestrator bind that fake at load time and are cached
 * by earlier cases — so in one shared process this file's real-llm
 * override would arrive too late. A fresh process is the honest fix
 * (A4 precedent — retries-complete.cjs proved the same failure).
 *
 * What is covered:
 * - (a) a transient failure on the agent-pinned model retries on the
 *   fallback model and succeeds — the fallback model is proven
 *   attempted, not just the run succeeding: the recorded model on
 *   the result is the fallback, and the fetch log shows the pinned
 *   model on the first attempts and the fallback on the retry.
 * - (b) a non-retryable failure does not switch models (exactly one
 *   fetch, on the pinned model only).
 * - (c) agent model == fallback → no switch, the retry runs on the
 *   same model (every fetch carries the fallback model).
 * - (d) unit: the fallback constant is the Google preset's default
 *   model, gemini-3.5-flash-lite, resolved from llmProviders.
 * - (e) no key can serve the fallback model → the attempt fails
 *   honestly and the recorded failure names the fallback pin.
 *
 * What is NOT covered here, honestly: live provider answers, and the
 * graph / executor / orchestrator paths (other lanes own those).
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

// Real LLM module, not the canned fake: the fallback switch under test
// sits above chatCompletion, and only the real module turns stubbed
// 503s into the failure shapes the retry loop decides on — and records
// the model actually attempted per call.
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
const { getProviderPreset } = require('@/lib/llmProviders')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')

const USER = jwtFake.USER_A_ID

// The platform fallback model (A12): the Google preset's default.
const FALLBACK_MODEL = 'gemini-3.5-flash-lite'
// A pinned model that is NOT the fallback, but that a Google key can
// serve (it is in the Google preset's model list).
const PINNED_MODEL = 'gemini-3.8-flash'

// Fixture keys: recognisable, last-4 distinct, never real.
const GOOGLE_KEY = { provider: 'google', key: 'test-google-good-1111', model: 'gemini-3.5-flash-lite', source: 'stored' }
const OPENAI_KEY = { provider: 'openai', key: 'test-openai-good-bbbb', model: 'gpt-4o-mini', source: 'stored' }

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
 * Every call is recorded (url + key + the model the request body asked
 * for) so tests can prove which model each attempt actually used.
 */
function stubFetch(plan) {
  const calls = []
  const counts = new Map()
  global.fetch = async (url, init) => {
    const auth = init?.headers?.Authorization || init?.headers?.['x-api-key'] || ''
    const key = String(auth).replace(/^Bearer\s+/, '')
    let model = null
    try {
      model = JSON.parse(String(init?.body ?? '')).model ?? null
    } catch {
      model = null
    }
    calls.push({ url: String(url), key, model })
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
    models() {
      return calls.map((c) => c.model)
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

async function seedAgent(extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'No-graph fallback agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    createdAt: new Date(),
    ...extra,
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: 'doc-1',
    text: 'The refund window is seven days.',
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  return agentId
}

test('critic-nograph-fallback (d): the fallback is the Google preset default model', async () => {
  const preset = getProviderPreset('google')
  assert.ok(preset, 'no Google preset in llmProviders')
  assert.strictEqual(preset.defaultModel, FALLBACK_MODEL, `the Google default must be ${FALLBACK_MODEL}, got ${preset.defaultModel}`)
})

test('critic-nograph-fallback (a): a transient failure on the pinned model retries on the fallback model and succeeds', async () => {
  const agentId = await seedAgent({ model: PINNED_MODEL })
  // Attempt 0 on the pinned model: 503 + the chain's own internal
  // 503 retry → the whole chain fails transiently. The run-level
  // retry then runs on the fallback model and answers; the critic
  // evaluation of the answer is the last fetch.
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
      okResponse('FALLBACK-ANSWER'),
      okResponse(passingEvaluationJson()),
    ],
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: agentId.toHexString(),
    input: 'What is the refund window?',
    agentKey: GOOGLE_KEY,
  })
  assert.strictEqual(result.ok, true, `the fallback retry must succeed: ${JSON.stringify(result)}`)
  assert.strictEqual(result.output, 'FALLBACK-ANSWER', `the answer must come from the fallback retry, got: ${result.output}`)
  // The fallback model was actually attempted — proven two ways: the
  // recorded model on the result, and the fetch log's model per call.
  assert.strictEqual(result.model, FALLBACK_MODEL, `the recorded model must be the fallback, got: ${result.model}`)
  assert.strictEqual(stub.calls.length, 4, `expected 4 fetches, got ${stub.calls.length}`)
  assert.deepStrictEqual(
    stub.models(),
    [PINNED_MODEL, PINNED_MODEL, FALLBACK_MODEL, FALLBACK_MODEL],
    `the first attempts must use the pinned model and the retry + critic the fallback, got: ${JSON.stringify(stub.models())}`,
  )
  // The 503 attempts are proven by the fetch log itself: the stub
  // only answers on the third call, so the first two fetches on the
  // pinned model must have been the 503s. (The success result carries
  // no `failures` field by design — failures ride only on failed
  // results, same as the graph path — so there is nothing to assert
  // there.)
  const events = dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
  assert.ok(events.length >= 1, 'the fallback answer must still get an evaluation event')
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-nograph-fallback (b): a non-retryable failure does not switch models', async () => {
  const agentId = await seedAgent({ model: PINNED_MODEL })
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [errorResponse(400, 'Invalid model: bad-model')],
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: agentId.toHexString(),
    input: 'What is the refund window?',
    agentKey: GOOGLE_KEY,
  })
  assert.strictEqual(result.ok, false, 'a 400 must fail the run')
  // Exactly one fetch, on the pinned model only — no retry, no switch.
  assert.strictEqual(stub.calls.length, 1, `a 400 must be tried exactly once, got ${stub.calls.length}`)
  assert.deepStrictEqual(stub.models(), [PINNED_MODEL], `the only attempt must use the pinned model, got: ${JSON.stringify(stub.models())}`)
  assert.ok(
    (result.failures ?? []).some((f) => f.status === 400),
    `the recorded failure must keep its 400 status, got: ${JSON.stringify(result.failures)}`,
  )
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-nograph-fallback (c): agent model == fallback → no switch, retry on the same model', async () => {
  const agentId = await seedAgent({ model: FALLBACK_MODEL })
  // Attempt 0 on the fallback model: 503 + its internal 503 retry →
  // the run-level retry runs on the SAME model (it already IS the
  // fallback) and answers; the critic is the last fetch.
  const stub = stubFetch({
    [GOOGLE_KEY.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
      okResponse('SAME-MODEL-ANSWER'),
      okResponse(passingEvaluationJson()),
    ],
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: agentId.toHexString(),
    input: 'What is the refund window?',
    agentKey: GOOGLE_KEY,
  })
  assert.strictEqual(result.ok, true, `the same-model retry must succeed: ${JSON.stringify(result)}`)
  assert.strictEqual(result.output, 'SAME-MODEL-ANSWER', `the answer must come from the retry, got: ${result.output}`)
  assert.strictEqual(result.model, FALLBACK_MODEL, `the recorded model must stay the fallback, got: ${result.model}`)
  assert.strictEqual(stub.calls.length, 4, `expected 4 fetches, got ${stub.calls.length}`)
  assert.ok(
    stub.models().every((m) => m === FALLBACK_MODEL),
    `every attempt must use the fallback model (no switch), got: ${JSON.stringify(stub.models())}`,
  )
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the fixture key leaked into the result')
})

test('critic-nograph-fallback (e): no key can serve the fallback model → the attempt fails honestly and names it', async () => {
  // The pinned model is OpenAI's, served by the OpenAI key, which
  // 503s twice (its internal retry spent). The fallback is Google's
  // lite model, which no candidate key can serve — so both run-level
  // retry attempts fail with zero fetches and the recorded failure
  // names the fallback pin.
  const agentId = await seedAgent({ model: 'gpt-4o-mini' })
  const stub = stubFetch({
    [OPENAI_KEY.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
    ],
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: agentId.toHexString(),
    input: 'What is the refund window?',
    agentKey: OPENAI_KEY,
  })
  assert.strictEqual(result.ok, false, 'an unservable fallback must fail the run')
  // Exactly the two 503 fetches of attempt 0 — the fallback attempts
  // make no fetch at all (no key can serve the pin).
  assert.strictEqual(stub.calls.length, 2, `expected exactly the 2 pinned-model fetches, got ${stub.calls.length}`)
  assert.deepStrictEqual(stub.models(), ['gpt-4o-mini', 'gpt-4o-mini'], `only the pinned model may be fetched, got: ${JSON.stringify(stub.models())}`)
  assert.ok(
    (result.failures ?? []).some((f) => (f.message ?? '').includes(FALLBACK_MODEL)),
    `a recorded failure must name the unservable fallback pin, got: ${JSON.stringify(result.failures)}`,
  )
  assert.strictEqual(result.error, 'No inference provider accepted the request.', `the run error must stay the honest provider message, got: ${result.error}`)
  assert.ok(!JSON.stringify(result).includes('test-openai-good-bbbb'), 'the fixture key leaked into the result')
})

if (require.main === module) {
  run()
}
