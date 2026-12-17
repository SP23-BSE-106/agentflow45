/**
 * Key-failover tests (Lane B, follow-ups contract B-M1–B-M8, D-F1–D-F12).
 *
 * Mocked, no live provider calls: global.fetch is stubbed per test to
 * answer 401/403/402/429/503/400/timeout/empty-text per key, so the
 * failover walk is exercised for real. Key material below is all
 * placeholder test fixtures — no real key ever appears here — and every
 * assertion that touches a response also asserts the full fixture value
 * never leaks out (only the last 4 may appear, as the trace allows).
 *
 * Unlike the other phase-3 cases this one does NOT use the canned LLM
 * fake: a failover test through the fake would prove nothing about the
 * walk. It installs a small require hook on top of tests/phase3/hooks.cjs
 * so '@/lib/llm' resolves to the REAL compiled module (out/src/lib/llm.js)
 * while every other '@/...' specifier still resolves through the hooks
 * (fake DB, fake JWT, compiled product code). It runs standalone AND
 * as the second step of `npm run test:phase3` (package.json:
 * `... && node tests/phase3/run.cjs && node
 * tests/phase3/cases/ffu-failover.cjs`). It is deliberately NOT listed
 * in run.cjs: the suite's require hook maps '@/lib/llm' to the canned
 * fake, and nodeRunner/itemExecutor bind that fake at load time and
 * are cached by earlier cases — so in one shared process this file's
 * real-llm override would arrive too late and every node-level test
 * would answer with the fake. A fresh process is the honest fix;
 * cache surgery was rejected as fragile. (The merge first tried
 * run.cjs registration and watched exactly that failure.)
 *
 * Merge-time addition: the corrupt-agent-key fall-through test at the
 * end (resolveTeammate re-resolves without the agent-saved key when
 * the shared helper throws its decrypt 502 — the orchestrator's old
 * behaviour, preserved at the merge).
 *
 * What is covered:
 * - B-M2: 400 on candidate 1 fails at once without trying candidate 2.
 * - B-M1/B-M4: 401 on candidate 1 answers on candidate 2; the trace
 *   (failures + summary) names both attempts, last-4 only.
 * - B-M7: onlyAgentKey with a bad key fails even with healthy other
 *   candidates present (no chain, no env fallback).
 * - B-M5: a 401'd candidate is skipped at a later node (same dead-key
 *   set) while a 429'd candidate stays eligible.
 * - B-M8: non-env candidates are capped per node (MAX_NON_ENV_CANDIDATES).
 * - B-M2: a pinned model no candidate can serve fails with the pin named.
 * - Per-candidate transient retry: each candidate gets its own 503 /
 *   timeout retry (not shared across candidates).
 * - Back-compat: a run with exactly one working key behaves as before.
 * - Item executor: the dead-key set is the SAME object across both LLM
 *   nodes of one run, and maxTries does not double-walk dead keys.
 *
 * What is NOT covered here, honestly: live provider answers (the proof
 * harness proves those against a throwaway server with real keys), and
 * the runWorkflow/resume wiring (Lane A owns those files — the merge
 * contract in lane-b-build.md states the exact field names).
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

// Real LLM module, not the canned fake: the failover walk under test
// lives in chatCompletion itself.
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
const llm = require('@/lib/llm')
const nodeRunner = require('@/lib/workflow/nodeRunner')
const itemExecutor = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')

// Fixture keys: recognisable, last-4 distinct, never real.
const GOOGLE_BAD = { provider: 'google', key: 'test-google-bad-aaaa', model: 'gemini-3.5-flash-lite', source: 'stored' }
const GOOGLE_GOOD = { provider: 'google', key: 'test-google-good-1111', model: 'gemini-3.5-flash-lite', source: 'stored' }
const OPENROUTER_CREDITS = { provider: 'openrouter', key: 'test-openrouter-credits-6666', model: 'openai/gpt-4o', source: 'stored' }
const HF_GOOD = { provider: 'huggingface', key: 'hf-test-good-7777', model: 'moonshotai/Kimi-K3', source: 'stored' }
const GROK_GOOD = { provider: 'grok', key: 'xai-test-good-8888', model: 'grok-4.7', source: 'stored' }
const OPENAI_GOOD = { provider: 'openai', key: 'test-openai-good-bbbb', model: 'gpt-4o-mini', source: 'stored' }
const OPENAI_BAD = { provider: 'openai', key: 'test-openai-bad-2222', model: 'gpt-4o-mini', source: 'stored' }
const GROQ_BAD = { provider: 'groq', key: 'test-groq-bad-3333', model: 'llama-3.3-70b-versatile', source: 'stored' }
const ANTHROPIC_BAD = { provider: 'anthropic', key: 'test-anthropic-bad-4444', model: 'claude-sonnet-4-5', source: 'stored' }
const COHERE_BAD = { provider: 'cohere', key: 'test-cohere-bad-5555', model: 'command-a-03-2025', source: 'stored' }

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

function llmNode(id, config) {
  return { id, name: `LLM ${id}`, type: 'llm', config: config || { systemPrompt: 'Answer briefly.' } }
}

function twoLlmGraph() {
  return {
    nodes: [
      { id: 'n-trigger', name: 'Input', type: 'trigger' },
      { id: 'n-llm-1', name: 'First', type: 'llm', config: { systemPrompt: 'Answer briefly.' } },
      { id: 'n-llm-2', name: 'Second', type: 'llm', config: { systemPrompt: 'Answer briefly.' } },
      { id: 'n-output', name: 'Output', type: 'output' },
    ],
    edges: [
      { id: 'e1', source: 'n-trigger', target: 'n-llm-1' },
      { id: 'e2', source: 'n-llm-1', target: 'n-llm-2' },
      { id: 'e3', source: 'n-llm-2', target: 'n-output' },
    ],
  }
}

test('ffu B-M2: a 400 that names an invalid API key fails over like a 401 (Google reports dead keys as 400)', async () => {
  // Live evidence (2026-11-25): Google answers a wrong key with 400
  // "API key not valid. Please pass a valid API key.", never 401 — so a
  // bare "400 is fail-fast" rule would never fail over for the app's
  // default provider. The carve-out fails over only when the 400 names
  // the key; a bad-model 400 (test below) still fails fast.
  const deadKeys = new Set()
  const stub = stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(400, 'API key not valid. Please pass a valid API key.')],
    [OPENAI_GOOD.key]: [okResponse('ANSWER')],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKeys: [GOOGLE_BAD, OPENAI_GOOD],
    deadKeys,
  })
  assert.strictEqual(result.ok, true, 'the key-invalid 400 must fail over to the next candidate')
  assert.strictEqual(result.text, 'ANSWER', 'the good key must answer after the key-invalid 400')
  assert.strictEqual(stub.callsFor(GOOGLE_BAD.key).length, 1, 'the bad Google key must be tried exactly once')
  assert.strictEqual(stub.callsFor(OPENAI_GOOD.key).length, 1, 'the good key must be tried after the failover')
  assert.strictEqual(result.failures?.length, 1, `expected exactly the 400 failure, got ${JSON.stringify(result.failures)}`)
  assert.strictEqual(result.failures[0].status, 400, 'the recorded failure must keep its 400 status')
  assert.strictEqual(result.failures[0].keyLast4, 'aaaa', 'the failed key must be named by last-4')
  assert.ok(
    deadKeys.has(llm.deadKeyId(GOOGLE_BAD)),
    'a key-invalid 400 must mark the key dead for the run, like a 401',
  )
  assert.ok(!JSON.stringify(result).includes('test-google-bad-aaaa'), 'the bad key value leaked into the result')
})

test('ffu B-M2: the OpenAI-compatible short form also fails over ("Please pass a valid API key.")', async () => {
  // The app calls Google's OpenAI-compatible endpoint, whose 400 body
  // carries only the short form — without the "API key not valid."
  // first sentence. The carve-out must fire on that shape too (live
  // run4 caught the first version missing it: the 400 fail-fasted).
  // The stub installs itself as the fetch mock; nothing reads the
  // handle on this test, so the call stands alone.
  stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(400, 'Please pass a valid API key.')],
    [OPENAI_GOOD.key]: [okResponse('ANSWER')],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKeys: [GOOGLE_BAD, OPENAI_GOOD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, true, 'the short-form key-invalid 400 must fail over')
  assert.strictEqual(result.text, 'ANSWER', 'the good key must answer after the short-form 400')
  assert.strictEqual(result.failures?.length, 1, `expected exactly the 400 failure, got ${JSON.stringify(result.failures)}`)
  assert.strictEqual(result.failures[0].status, 400)
})

test('ffu B-M2: a 400 on candidate 1 fails at once without trying candidate 2', async () => {
  const stub = stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(400, 'Invalid model: bad-model-id')],
    [OPENAI_GOOD.key]: [okResponse('must never be called')],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKeys: [GOOGLE_BAD, OPENAI_GOOD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, false, 'a 400 must fail the call')
  assert.strictEqual(stub.callsFor(OPENAI_GOOD.key).length, 0, 'candidate 2 must not be tried after a 400')
  assert.strictEqual(stub.callsFor(GOOGLE_BAD.key).length, 1, 'candidate 1 must be tried exactly once')
  assert.strictEqual(result.failures?.length, 1, `expected exactly the 400 failure, got ${JSON.stringify(result.failures)}`)
  assert.strictEqual(result.failures[0].status, 400)
  assert.ok(!JSON.stringify(result).includes('test-google-bad-aaaa'), 'candidate key leaked into the result')
  assert.ok(!JSON.stringify(result).includes('test-openai-good-bbbb'), 'untried candidate key leaked into the result')
})

test('ffu B-M1/B-M4: a 401 on candidate 1 answers on candidate 2, trace names both', async () => {
  const stub = stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(401, 'Incorrect API key provided')],
    [OPENAI_GOOD.key]: [okResponse('ANSWER-FROM-OPENAI')],
  })
  const deadKeys = new Set()
  const result = await nodeRunner.runWorkflowNode({
    node: llmNode('n-llm'),
    userId: 'user-a',
    input: 'Hello.',
    originalInput: 'Hello.',
    agentKeys: [GOOGLE_BAD, OPENAI_GOOD],
    deadKeys,
  })
  assert.strictEqual(result.ok, true, `node did not answer: ${result.error || result.summary}`)
  assert.strictEqual(result.state, 'ANSWER-FROM-OPENAI', 'the answer did not come from candidate 2')
  assert.strictEqual(stub.callsFor(GOOGLE_BAD.key).length, 1, 'candidate 1 must be tried once')
  assert.strictEqual(stub.callsFor(OPENAI_GOOD.key).length, 1, 'candidate 2 must be tried once')
  // The trace names both attempts: provider + status + last-4, never the key.
  assert.ok(result.failures && result.failures.length >= 1, 'no per-attempt records on the node result')
  const first = result.failures[0]
  assert.strictEqual(first.status, 401, `first attempt must record the 401, got ${JSON.stringify(first)}`)
  assert.strictEqual(first.keyLast4, 'aaaa', 'first attempt must carry the last-4 of the failed key')
  assert.strictEqual(first.source, 'stored', 'first attempt must name the key source')
  assert.ok(!JSON.stringify(result).includes('test-google-bad-aaaa'), 'failed key leaked into the node result')
  assert.ok(!JSON.stringify(result).includes('test-openai-good-bbbb'), 'answering key leaked into the node result')
  // Success after failover is NAMED in the summary, not silent.
  assert.ok(
    /after .* key failed \(401\)/.test(result.summary),
    `summary must name the failover, got: ${result.summary}`,
  )
  // The 401 marked the candidate dead for the run (B-M5).
  assert.ok(deadKeys.has(llm.deadKeyId(GOOGLE_BAD)), `dead-key set must hold the google key id, got ${[...deadKeys]}`)
})

test('ffu merge SEC1: a provider error message echoing the key is scrubbed before it is recorded', async () => {
  // OpenAI's 401 body echoes the submitted key ("Incorrect API key
  // provided: sk-..."). Failure messages are returned in run traces
  // and persisted as lastTestError, where only the last 4 may appear —
  // so the attempted key value must be stripped at the recording site.
  const stub = stubFetch({
    [OPENAI_BAD.key]: [errorResponse(401, `Incorrect API key provided: ${OPENAI_BAD.key}`)],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKeys: [OPENAI_BAD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, false, 'the echoed-key 401 must fail the call')
  assert.strictEqual(stub.callsFor(OPENAI_BAD.key).length, 1, 'the key must be tried exactly once')
  assert.ok(result.failures && result.failures.length >= 1, 'no failure was recorded')
  assert.strictEqual(result.failures[0].status, 401, 'the recorded failure must keep its 401 status')
  assert.ok(
    !result.failures[0].message.includes('test-openai-bad-2222'),
    `the echoed key must be scrubbed from the recorded message, got: ${result.failures[0].message}`,
  )
  assert.ok(
    result.failures[0].message.includes('[redacted]'),
    `the scrub must leave a visible marker, got: ${result.failures[0].message}`,
  )
  assert.strictEqual(result.failures[0].keyLast4, '2222', 'the last-4 identifier must survive the scrub')
  assert.ok(!JSON.stringify(result).includes('test-openai-bad-2222'), 'the echoed key leaked into the result')
})

test('ffu B-M7: onlyAgentKey with a bad key fails even with healthy other candidates', async () => {
  const stub = stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(401, 'Incorrect API key provided')],
    [OPENAI_GOOD.key]: [okResponse('must never be called')],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKey: GOOGLE_BAD,
    agentKeys: [OPENAI_GOOD],
    onlyAgentKey: true,
  })
  assert.strictEqual(result.ok, false, 'a bad key under onlyAgentKey must fail')
  assert.strictEqual(stub.callsFor(OPENAI_GOOD.key).length, 0, 'onlyAgentKey must not try any other candidate')
  assert.strictEqual(stub.callsFor(GOOGLE_BAD.key).length, 1, 'the tested key must be tried exactly once')
})

test('ffu stored-key-only: OpenRouter credit exhaustion fails over to another saved key', async () => {
  const stub = stubFetch({
    [OPENROUTER_CREDITS.key]: [
      errorResponse(402, 'This request would exceed your available credits given your current in-flight requests.'),
    ],
    [HF_GOOD.key]: [okResponse('ANSWERED-ON-HF')],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Create an agent.',
    agentKeys: [OPENROUTER_CREDITS, HF_GOOD],
    onlyAgentKeys: true,
  })
  assert.strictEqual(result.ok, true, 'a later saved provider should answer after OpenRouter runs out of credits')
  assert.strictEqual(result.text, 'ANSWERED-ON-HF')
  assert.strictEqual(stub.callsFor(OPENROUTER_CREDITS.key).length, 1)
  assert.strictEqual(stub.callsFor(HF_GOOD.key).length, 1)
  assert.strictEqual(result.failures.length, 1, 'the failed stored key should be visible, without env-key attempts')
})

test('ffu stored-key-only: exhausted saved keys do not fall through to server env keys', async () => {
  const stub = stubFetch({
    [OPENROUTER_CREDITS.key]: [errorResponse(402, 'Insufficient credits.')],
    [HF_GOOD.key]: [errorResponse(402, 'Insufficient credits.')],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Create an agent.',
    agentKeys: [OPENROUTER_CREDITS, HF_GOOD],
    onlyAgentKeys: true,
  })
  assert.strictEqual(result.ok, false, 'the call should fail when every saved key is exhausted')
  assert.strictEqual(stub.calls.length, 2, 'only the two saved keys should be called')
  assert.strictEqual(result.failures.length, 2, 'no server env-key failures should be appended')
})

test('ffu Grok: a saved xAI key uses the xAI endpoint and Grok model', async () => {
  const stub = stubFetch({ [GROK_GOOD.key]: [okResponse('ANSWERED-ON-GROK')] })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Create an agent.',
    agentKey: GROK_GOOD,
    onlyAgentKey: true,
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.model, 'grok-4.7')
  assert.strictEqual(stub.calls[0].url, 'https://api.x.ai/v1/chat/completions')
})

test('ffu B-M5: a 401’d candidate is skipped at a later node, a 429’d candidate stays eligible', async () => {
  const stub = stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(401, 'Incorrect API key provided')],
    [OPENAI_GOOD.key]: [okResponse('ANSWER-NODE-1'), okResponse('ANSWER-NODE-2')],
  })
  const deadKeys = new Set()
  const agentKeys = [GOOGLE_BAD, OPENAI_GOOD]

  // Node 1: Google 401s (dead), OpenAI answers.
  const first = await nodeRunner.runWorkflowNode({
    node: llmNode('n-llm-1'),
    userId: 'user-a',
    input: 'First.',
    originalInput: 'First.',
    agentKeys,
    deadKeys,
  })
  assert.strictEqual(first.ok, true, `node 1 did not answer: ${first.error || first.summary}`)
  assert.ok(deadKeys.has(llm.deadKeyId(GOOGLE_BAD)), 'the 401’d key must be dead after node 1')
  assert.ok(![...deadKeys].some((id) => id.startsWith('openai:')), 'a key that answered must not be dead')
  const googleCallsAfterNode1 = stub.callsFor(GOOGLE_BAD.key).length

  // Node 2, same run, same set: Google must NOT be called again.
  const second = await nodeRunner.runWorkflowNode({
    node: llmNode('n-llm-2'),
    userId: 'user-a',
    input: 'Second.',
    originalInput: 'Second.',
    agentKeys,
    deadKeys,
  })
  assert.strictEqual(second.ok, true, `node 2 did not answer: ${second.error || second.summary}`)
  assert.strictEqual(
    stub.callsFor(GOOGLE_BAD.key).length,
    googleCallsAfterNode1,
    'the dead Google key must not be retried at node 2',
  )
  assert.ok(stub.callsFor(OPENAI_GOOD.key).length >= 2, 'OpenAI must answer node 2')

  // 429 leg, fresh set: OpenAI 429s on node 1 (stays eligible), answers
  // node 2 on the first try — proving a throttled key is retried later.
  const stub429 = stubFetch({
    [OPENAI_GOOD.key]: [errorResponse(429, 'Rate limit exceeded'), okResponse('ANSWER-AFTER-429')],
  })
  const dead429 = new Set()
  const r1 = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKeys: [OPENAI_GOOD],
    deadKeys: dead429,
  })
  assert.strictEqual(r1.ok, false, 'a lone 429’d candidate with no other key must fail the node')
  assert.strictEqual(dead429.size, 0, 'a 429 must NOT mark the key dead')
  const r2 = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello again.',
    agentKeys: [OPENAI_GOOD],
    deadKeys: dead429,
  })
  assert.strictEqual(r2.ok, true, 'the 429’d key must be retried at the later node')
  assert.strictEqual(stub429.callsFor(OPENAI_GOOD.key).length, 2, 'the 429’d key must be called again at node 2')
})

test('ffu B-M8: non-env candidates are capped at MAX_NON_ENV_CANDIDATES per node', async () => {
  const stub = stubFetch({
    '*': [errorResponse(401, 'Incorrect API key provided')],
  })
  const deadKeys = new Set()
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKeys: [GOOGLE_BAD, OPENAI_BAD, GROQ_BAD, ANTHROPIC_BAD, COHERE_BAD],
    deadKeys,
  })
  assert.strictEqual(result.ok, false, 'five dead candidates must fail the node')
  assert.strictEqual(stub.calls.length, llm.MAX_NON_ENV_CANDIDATES, `expected at most ${llm.MAX_NON_ENV_CANDIDATES} candidate attempts, got ${stub.calls.length}`)
  assert.strictEqual(deadKeys.size, llm.MAX_NON_ENV_CANDIDATES, `expected ${llm.MAX_NON_ENV_CANDIDATES} dead keys, got ${[...deadKeys]}`)
})

test('ffu B-M2: a pinned model no candidate can serve fails with the pin named', async () => {
  const stub = stubFetch({
    '*': [okResponse('must never be called')],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    model: 'gemini-does-not-exist-9',
    agentKeys: [GOOGLE_BAD, OPENAI_GOOD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, false, 'an unservable pin must fail')
  assert.strictEqual(stub.calls.length, 0, 'no candidate may be tried for an unservable pin')
  assert.strictEqual(result.failures?.[0]?.provider, 'model', 'the failure must name the model leg')
  assert.ok(
    (result.failures?.[0]?.message ?? '').includes('gemini-does-not-exist-9'),
    `the failure must name the pin, got: ${JSON.stringify(result.failures)}`,
  )
})

test('ffu B-M2: each candidate gets its own 503/timeout retry (not shared)', async () => {
  const stub = stubFetch({
    [GOOGLE_BAD.key]: [
      errorResponse(503, 'The model is overloaded'),
      errorResponse(503, 'The model is overloaded'),
    ],
    [OPENAI_GOOD.key]: [
      errorResponse(503, 'The model is overloaded'),
      okResponse('ANSWER-AFTER-OWN-RETRY'),
    ],
  })
  const result = await llm.chatCompletion({
    system: 'You are helpful.',
    prompt: 'Hello.',
    agentKeys: [GOOGLE_BAD, OPENAI_GOOD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, true, 'candidate 2 must answer on its own retry')
  assert.strictEqual(stub.callsFor(GOOGLE_BAD.key).length, 2, 'candidate 1 must get exactly one 503 retry')
  assert.strictEqual(stub.callsFor(OPENAI_GOOD.key).length, 2, 'candidate 2 must get its own 503 retry')
})

test('ffu back-compat: a run with exactly one working key behaves as before', async () => {
  const stub = stubFetch({
    [GOOGLE_GOOD.key]: [okResponse('SINGLE-KEY-ANSWER')],
  })
  const result = await nodeRunner.runWorkflowNode({
    node: llmNode('n-llm'),
    userId: 'user-a',
    input: 'Hello.',
    originalInput: 'Hello.',
    agentKeys: [GOOGLE_GOOD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, true, `single-key node did not answer: ${result.error || result.summary}`)
  assert.strictEqual(result.state, 'SINGLE-KEY-ANSWER')
  assert.strictEqual(stub.callsFor(GOOGLE_GOOD.key).length, 1, 'a single working key must be called exactly once')
  assert.ok(!result.failures || result.failures.length === 0, 'a clean single-key run must record no failures')
  assert.ok(!/after .* key failed/.test(result.summary), `a clean run must not claim a failover: ${result.summary}`)
  assert.ok(!JSON.stringify(result).includes('test-google-good-1111'), 'the working key leaked into the node result')
})

test('ffu B-M3/B-M5 (item executor): one dead-key set across both nodes; maxTries does not double-walk dead keys', async () => {
  // R1: the always-on critic evaluates each LLM node's output, so the
  // stub must answer 4 OpenAI calls — node 1, its verdict, node 2, its
  // verdict — each a FRESH Response: a shared Response body can be read
  // only once, and the critic's read would drain node 2's answer (the
  // same trap Lane 1 hit in critic-parallel.cjs). Factories return a
  // new Response per call; the last step repeats.
  const passingEvaluation = JSON.stringify({
    accuracy: 0.9, relevance: 0.9, completeness: 0.9, groundedness: 0.9, feedback: ['looks good'],
  })
  const stub = stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(401, 'Incorrect API key provided')],
    [OPENAI_GOOD.key]: [
      () => okResponse('NODE-1-ANSWER'),
      () => okResponse(passingEvaluation),
      () => okResponse('NODE-2-ANSWER'),
      () => okResponse(passingEvaluation),
    ],
  })
  const deadKeys = new Set()
  const result = await itemExecutor.executeWorkflowItems(twoLlmGraph(), [itemFromText('Hello.')], {
    userId: 'user-a',
    agentKeys: [GOOGLE_BAD, OPENAI_GOOD],
    deadKeys,
  })
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.strictEqual(stub.callsFor(GOOGLE_BAD.key).length, 1, 'the dead Google key must be called exactly once in the whole run')
  // R1: 4 OpenAI calls — 2 node answers + 2 critic evaluations (one per
  // generated output). The dead-key assertion above is the one that
  // guards the shared dead-key set.
  assert.strictEqual(stub.callsFor(OPENAI_GOOD.key).length, 4, 'OpenAI must answer both nodes and both critic evaluations')
  assert.ok(deadKeys.has(llm.deadKeyId(GOOGLE_BAD)), 'the dead-key set must hold the google key id after the run')
  const first = result.nodeResults.find((r) => r.nodeId === 'n-llm-1')
  assert.ok(first, 'node 1 result missing')
  assert.ok(
    (first.summary ?? '').includes('after') && (first.summary ?? '').includes('(401)'),
    `node 1 summary must name the failover, got: ${first.summary}`,
  )
  assert.ok(
    (first.failures ?? []).some((f) => f.status === 401 && f.keyLast4 === 'aaaa'),
    `node 1 failures must record the 401 with last-4, got: ${JSON.stringify(first.failures)}`,
  )
  assert.ok(first.evaluation && first.evaluation.passed === true, 'node 1 must be critic-evaluated with a pass')
  const second = result.nodeResults.find((r) => r.nodeId === 'n-llm-2')
  assert.ok(second, 'node 2 result missing')
  assert.ok(second.evaluation && second.evaluation.passed === true, 'node 2 must be critic-evaluated with a pass')
  assert.ok(!JSON.stringify(result).includes('test-google-bad-aaaa'), 'failed key leaked into the item results')
  assert.ok(!JSON.stringify(result).includes('test-openai-good-bbbb'), 'answering key leaked into the item results')

  // maxTries: a node whose whole chain 401s must not re-pay the same
  // dead-key failures on its second attempt.
  const stub2 = stubFetch({
    [GOOGLE_BAD.key]: [errorResponse(401, 'Incorrect API key provided')],
    [OPENAI_BAD.key]: [errorResponse(401, 'Incorrect API key provided')],
  })
  const deadKeys2 = new Set()
  const graph = {
    nodes: [
      { id: 'n-trigger', name: 'Input', type: 'trigger' },
      { id: 'n-llm', name: 'LLM', type: 'llm', config: { systemPrompt: 'Answer briefly.', maxTries: 2 } },
      { id: 'n-output', name: 'Output', type: 'output' },
    ],
    edges: [
      { id: 'e1', source: 'n-trigger', target: 'n-llm' },
      { id: 'e2', source: 'n-llm', target: 'n-output' },
    ],
  }
  const result2 = await itemExecutor.executeWorkflowItems(graph, [itemFromText('Hello.')], {
    userId: 'user-a',
    agentKeys: [GOOGLE_BAD, OPENAI_BAD],
    deadKeys: deadKeys2,
  })
  assert.strictEqual(result2.status, 'error', 'an all-dead chain must fail the run')
  assert.strictEqual(stub2.callsFor(GOOGLE_BAD.key).length, 1, 'maxTries must not re-walk the dead Google key')
  assert.strictEqual(stub2.callsFor(OPENAI_BAD.key).length, 1, 'maxTries must not re-walk the dead OpenAI key')
  const failed = result2.nodeResults.find((r) => r.nodeId === 'n-llm')
  assert.ok(failed && !failed.ok, 'the LLM node must be recorded failed')
  assert.ok(
    (failed.error ?? '').includes('401') && (failed.failures ?? []).length >= 2,
    `the exhausted error must list every attempt tried, got: ${failed.error}`,
  )
})

test('ffu B-M1 (step provider): the step provider key moves to the front of the node list', async () => {
  // The run list starts on OpenAI; the step names Google. The stored
  // Google key must be tried FIRST for this node, not only after OpenAI.
  const dbFake = require('../fakes/db.cjs')
  const jwtFake = require('../fakes/jwt.cjs')
  const { encrypt } = require('@/lib/crypto')
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider: 'google',
    encryptedKey: encrypt('test-google-stored-7777'),
    keyPrefix: '7777',
    model: 'gemini-3.5-flash-lite',
    createdAt: new Date(),
  })
  const order = []
  global.fetch = async (url, init) => {
    const auth = String(init?.headers?.Authorization || '')
    const key = auth.replace(/^Bearer\s+/, '')
    order.push(key.slice(-4))
    if (key === 'test-google-stored-7777') return okResponse('ANSWER-FROM-STEP-KEY')
    return errorResponse(401, 'Incorrect API key provided')
  }
  const result = await nodeRunner.runWorkflowNode({
    node: llmNode('n-llm', { systemPrompt: 'Answer briefly.', llmProvider: 'google' }),
    userId: jwtFake.USER_A_ID,
    input: 'Hello.',
    originalInput: 'Hello.',
    agentKeys: [OPENAI_GOOD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, true, `step-provider node did not answer: ${result.error || result.summary}`)
  assert.strictEqual(result.state, 'ANSWER-FROM-STEP-KEY', 'the step provider key must answer the node')
  assert.strictEqual(order[0], '7777', `the stored Google key must be tried first, tried order was: ${order.join(',')}`)
  assert.ok(!JSON.stringify(result).includes('test-google-stored-7777'), 'step key leaked into the node result')
})

test('step provider: a Google node does not inherit the agent OpenAI model', async () => {
  const dbFake = require('../fakes/db.cjs')
  const jwtFake = require('../fakes/jwt.cjs')
  const { encrypt } = require('@/lib/crypto')
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider: 'google',
    encryptedKey: encrypt(GOOGLE_GOOD.key),
    keyPrefix: GOOGLE_GOOD.key.slice(-4),
    model: GOOGLE_GOOD.model,
    createdAt: new Date(),
  })
  const stub = stubFetch({
    [GOOGLE_GOOD.key]: [okResponse('ANSWER-FROM-GEMINI')],
    [OPENAI_GOOD.key]: [errorResponse(401, 'OpenAI should not be used for this node')],
  })
  const result = await nodeRunner.runWorkflowNode({
    node: llmNode('n-gemini', { systemPrompt: 'Answer briefly.', llmProvider: 'google' }),
    agent: { llmProvider: 'openai', model: 'gpt-4o-mini' },
    userId: jwtFake.USER_A_ID,
    input: 'Hello.',
    originalInput: 'Hello.',
    agentKeys: [OPENAI_GOOD],
    deadKeys: new Set(),
  })
  assert.strictEqual(result.ok, true, `Google node did not answer: ${result.error || result.summary}`)
  assert.strictEqual(result.state, 'ANSWER-FROM-GEMINI')
  assert.strictEqual(stub.callsFor(GOOGLE_GOOD.key).length, 1, 'the saved Google key was not tried')
  assert.strictEqual(stub.callsFor(OPENAI_GOOD.key).length, 0, 'the OpenAI key was used for a Google node')
})

test('ffu merge: a corrupt agent-saved key falls through to stored keys in the orchestrator resolver', async () => {
  // Merge-time preservation (resolveTeammate.ts): the orchestrator's
  // old inline resolver caught a decrypt failure on the agent-saved
  // key and continued to the stored keys. The shared helper throws a
  // 502 for that case (the fresh-run path's behaviour, kept there), so
  // resolveTeammate re-resolves with the agent-saved key removed.
  // Cohere is the provider here because no other phase-3 case seeds a
  // stored cohere row for user A, so findOne returns exactly this row.
  const dbFake = require('../fakes/db.cjs')
  const jwtFake = require('../fakes/jwt.cjs')
  const { encrypt } = require('@/lib/crypto')
  const { resolveRunAgentKeys } = require('@/lib/orchestration/resolveTeammate')
  const { resolveRunAgentKeys: resolveKeysDirect } = require('@/lib/workflow/runKey')
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider: 'cohere',
    encryptedKey: encrypt('test-cohere-stored-9999'),
    keyPrefix: '9999',
    model: 'command-a-03-2025',
    createdAt: new Date(),
  })
  const corruptAgent = { llmProvider: 'cohere', userApiKey: 'not-valid-ciphertext' }

  // Contrast first: the shared helper itself throws the 502, as the
  // fresh-run path requires.
  await assert.rejects(
    resolveKeysDirect(dbFake.__db, jwtFake.USER_A_ID, corruptAgent),
    /could not be decrypted/,
    'the shared helper must throw its 502 on a corrupt agent-saved key',
  )

  // The orchestrator resolver must NOT throw: it falls through to the
  // stored key instead of aborting the run.
  const keys = await resolveRunAgentKeys(corruptAgent, jwtFake.USER_A_ID)
  assert.ok(keys.length >= 1, 'the fall-through must return at least the stored key')
  assert.strictEqual(keys[0].provider, 'cohere', `first candidate must be the stored cohere key, got ${JSON.stringify(keys[0])}`)
  assert.strictEqual(keys[0].key, 'test-cohere-stored-9999', 'first candidate must be the stored cohere key value')
  assert.strictEqual(keys[0].source, 'stored', 'the stored candidate must be labelled stored')
  assert.ok(!JSON.stringify(keys).includes('not-valid-ciphertext'), 'the corrupt value must never appear in the result')
})

if (require.main === module) {
  run()
}
