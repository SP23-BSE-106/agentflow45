/**
 * R6 — analytics accuracy (eval-fix Lane 5).
 *
 * Fixed behaviour under test:
 * - (a) `avgDurationMs` is the mean over decided runs with a REAL
 *   duration only: an in-progress run's duration is a partial
 *   snapshot and a row with no recorded duration contributes nothing
 *   — as the header in `stats.ts` always claimed. The same rule
 *   applies to a step's average duration in the slowest list.
 * - (b) The LLM layer reports the token counts the provider
 *   reported (`CompletionResult.usage`, via `extractUsage` — OpenAI
 *   `usage`, Anthropic `usage`, Gemini `usageMetadata`; never
 *   invented), and `recordCompletionCall` persists them, so a run
 *   whose provider reports usage gets a priced cost while a run
 *   whose provider stays silent stays honestly "unknown".
 * - (c) A row with an invalid `createdAt` normalises to null and
 *   never throws — one bad row cannot 500 GET /api/analytics.
 * - (d) `successRate` stays succeeded / execTotal: in-progress and
 *   cancelled runs are genuinely not successes, and leaving them
 *   out of the denominator would inflate the rate whenever runs are
 *   in flight or were cancelled. Pinned here, with the composition
 *   spelled out.
 *
 * Runs standalone (`node tests/phase3/cases/analytics-accuracy.cjs`,
 * after `tsc -p tests/phase3/tsconfig.json`) and via run.cjs (the
 * coordinator registers this file at merge). No live provider calls:
 * the `chatCompletion` check stubs `fetch` and uses a dummy key
 * value, never a real credential. No key material anywhere below.
 */
'use strict'

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const { test, run, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const analytics = require('@/app/api/analytics/handler')
const { summarizeRuns, toAnalyticsRunRow } = require('@/lib/analytics/stats')
const { recordCompletionCall } = require('@/lib/analytics/recordCall')
// The real LLM module, loaded by relative path on purpose: the
// harness maps '@/lib/llm' to the canned fake, and this file tests
// the real usage capture. The compiled module is what the suite
// builds into out/; a relative require bypasses the hook.
const realLlm = require('../out/src/lib/llm')

async function seedRun(overrides = {}) {
  const db = dbFake.__db
  const doc = {
    userId: jwtFake.USER_A_ID,
    kind: 'exec',
    agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    agentName: 'Test agent',
    status: 'success',
    input: 'hello',
    output: 'done',
    sourceCount: 0,
    provider: 'openai',
    model: 'gpt-4o-mini',
    error: null,
    createdAt: new Date(),
    ...overrides,
  }
  // A row with no duration at all simply omits the key, exactly as a
  // stored row that never recorded one. Only an explicit
  // `durationMs` in `overrides` adds the field.
  const result = await db.collection('workflow_runs').insertOne(doc)
  return result.insertedId
}

async function getAnalytics(token = 'tok-user-a', query = '') {
  jwtFake.__setToken(token)
  const res = await analytics.GET(req(`http://localhost:3000/api/analytics${query}`, { method: 'GET' }))
  return { res, body: await readJson(res) }
}

// Provider env vars the LLM registry reads. The stubbed-fetch tests
// clear all of them except a dummy OpenAI key, so the result cannot
// depend on whatever keys the ambient environment happens to carry.
const PROVIDER_ENV_VARS = [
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
]

function isolateOpenAiKey() {
  const saved = {}
  for (const name of PROVIDER_ENV_VARS) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
  // Dummy key value for the test only — never a real credential. It
  // only exists so the OpenAI preset endpoint has a key to attempt.
  process.env.OPENAI_API_KEY = 'phase3-test-key'
  return saved
}

function restoreEnv(saved) {
  for (const name of PROVIDER_ENV_VARS) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
}

test('analytics-accuracy: avgDurationMs ignores in-progress and duration-less runs', async () => {
  await seedRun({ status: 'success', durationMs: 100 })
  await seedRun({ status: 'completed', durationMs: 200 })
  await seedRun({ status: 'failed', durationMs: 300 })
  await seedRun({ status: 'cancelled', durationMs: 400 })
  // In-progress: 5000 ms is a partial snapshot, not a final duration.
  await seedRun({ status: 'running', durationMs: 5000 })
  // No duration recorded at all (key absent).
  await seedRun({ status: 'success', agentName: 'No duration agent' })
  // Explicit zero: also "no duration recorded", never a real 0 ms run.
  await seedRun({ status: 'success', durationMs: 0, agentName: 'Zero duration agent' })
  const { res, body } = await getAnalytics()
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.totals.execTotal, 7)
  assert.strictEqual(body.totals.inProgress, 1)
  // Mean over the four decided runs with a real duration only:
  // (100 + 200 + 300 + 400) / 4 = 250. The old code returned
  // (100+200+300+400+5000+300+0)/7 = 900 — deflated by the zeros and
  // swamped by the partial in-progress duration.
  assert.strictEqual(body.totals.avgDurationMs, 250, JSON.stringify(body.totals))
})

test('analytics-accuracy: avgDurationMs is null when no run has a real duration', async () => {
  await seedRun({ status: 'running', durationMs: 5000 })
  await seedRun({ status: 'success', agentName: 'No duration agent' })
  const { body } = await getAnalytics()
  assert.strictEqual(body.totals.execTotal, 2)
  assert.strictEqual(body.totals.avgDurationMs, null, JSON.stringify(body.totals))
  // ...but the same rows still count in the totals.
  assert.strictEqual(body.totals.inProgress, 1)
  assert.strictEqual(body.totals.succeeded, 1)
})

test('analytics-accuracy: avgDurationMs ignores duration-less steps in the slowest list', async () => {
  await seedRun({
    status: 'success',
    steps: [{ name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 900 }],
  })
  await seedRun({
    status: 'success',
    steps: [{ name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 0 }],
  })
  const { body } = await getAnalytics()
  assert.strictEqual(body.slowestSteps.length, 1, JSON.stringify(body.slowestSteps))
  assert.strictEqual(body.slowestSteps[0].name, 'Answer')
  assert.strictEqual(body.slowestSteps[0].calls, 2)
  // Only the one call with a real duration counts: 900 / 1, not
  // (900 + 0) / 2 = 450.
  assert.strictEqual(body.slowestSteps[0].avgDurationMs, 900, JSON.stringify(body.slowestSteps[0]))
})

test('analytics-accuracy: successRate counts every exec run — in-progress and cancelled are not successes', async () => {
  await seedRun({ status: 'success', durationMs: 100, agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa', agentName: 'A1' })
  await seedRun({ status: 'completed', durationMs: 200, agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa', agentName: 'A1' })
  await seedRun({ status: 'failed', durationMs: 300, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  await seedRun({ status: 'cancelled', durationMs: 400, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  await seedRun({ status: 'running', durationMs: 500, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  const { body } = await getAnalytics()
  // 2 succeeded out of 5 exec runs — the running and cancelled runs
  // sit in the denominator, so the rate cannot be inflated by
  // leaving unfinished work out of it.
  assert.strictEqual(body.totals.successRate, 2 / 5, JSON.stringify(body.totals))
  assert.strictEqual(body.byAgent[0].successRate, 0)
  assert.strictEqual(body.byAgent[1].successRate, 1)
  // Pure unit pin of the same semantics, without the API round trip.
  const totals = summarizeRuns([
    { id: 'a', agentId: null, agentName: null, kind: 'exec', status: 'success', durationMs: 10, provider: null, model: null, steps: [], createdAt: null },
    { id: 'b', agentId: null, agentName: null, kind: 'exec', status: 'running', durationMs: 10, provider: null, model: null, steps: [], createdAt: null },
  ])
  assert.strictEqual(totals.successRate, 1 / 2)
})

test('analytics-accuracy: a bad createdAt normalises to null and never throws', async () => {
  // Unit level: the throw used to be here (RangeError: Invalid time value).
  assert.strictEqual(toAnalyticsRunRow({ _id: 'x', status: 'success', createdAt: 'not-a-date' }).createdAt, null)
  assert.strictEqual(toAnalyticsRunRow({ _id: 'y', status: 'success', createdAt: '2026-13-99T99:99:99Z' }).createdAt, null)
  assert.strictEqual(toAnalyticsRunRow({ _id: 'z', status: 'success', createdAt: '' }).createdAt, null)
  assert.strictEqual(
    toAnalyticsRunRow({ _id: 'w', status: 'success', createdAt: '2026-12-02T10:00:00.000Z' }).createdAt,
    '2026-12-02T10:00:00.000Z',
  )
  // API level: one bad row cannot 500 the whole analytics read.
  await seedRun({ status: 'success', durationMs: 100, createdAt: 'not-a-date' })
  await seedRun({ status: 'failed', durationMs: 300, createdAt: '2026-13-99T99:99:99Z' })
  await seedRun({ status: 'success', durationMs: 200 })
  const { res, body } = await getAnalytics()
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.totals.total, 3)
  assert.strictEqual(body.totals.execTotal, 3)
  assert.strictEqual(body.totals.succeeded, 2)
  assert.strictEqual(body.totals.failed, 1)
  assert.strictEqual(body.totals.avgDurationMs, 200)
  const badRows = body.runs.filter((r) => r.createdAt === null)
  assert.strictEqual(badRows.length, 2, JSON.stringify(body.runs))
  assert.strictEqual(
    body.runs.filter((r) => r.createdAt !== null).length,
    1,
    JSON.stringify(body.runs),
  )
})

test('analytics-accuracy: extractUsage reads each provider shape and never invents a count', () => {
  // OpenAI-compatible usage.
  assert.deepStrictEqual(
    realLlm.extractUsage({ usage: { prompt_tokens: 123, completion_tokens: 45 } }),
    { inputTokens: 123, outputTokens: 45 },
  )
  // Anthropic native usage.
  assert.deepStrictEqual(
    realLlm.extractUsage({ usage: { input_tokens: 10, output_tokens: 20 } }),
    { inputTokens: 10, outputTokens: 20 },
  )
  // Gemini native usageMetadata.
  assert.deepStrictEqual(
    realLlm.extractUsage({ usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 8 } }),
    { inputTokens: 7, outputTokens: 8 },
  )
  // No usage reported at all: honest nulls, never zeros.
  assert.deepStrictEqual(realLlm.extractUsage({ choices: [{ message: { content: 'hi' } }] }), {
    inputTokens: null,
    outputTokens: null,
  })
  assert.deepStrictEqual(realLlm.extractUsage(null), { inputTokens: null, outputTokens: null })
  // Malformed counts are nulls, not numbers: a string, a negative,
  // and a missing half each read as unknown.
  assert.deepStrictEqual(
    realLlm.extractUsage({ usage: { prompt_tokens: '123', completion_tokens: -5 } }),
    { inputTokens: null, outputTokens: null },
  )
  assert.deepStrictEqual(
    realLlm.extractUsage({ usage: { prompt_tokens: 50 } }),
    { inputTokens: 50, outputTokens: null },
  )
})

test('analytics-accuracy: chatCompletion carries the provider-reported usage on the result', async () => {
  const originalFetch = globalThis.fetch
  const savedEnv = isolateOpenAiKey()
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: 'hello from the stubbed provider' } }],
      usage: { prompt_tokens: 1000, completion_tokens: 500 },
    }),
    text: async () => '{"choices":[{"message":{"content":"hello"}}]}',
  })
  try {
    const completion = await realLlm.chatCompletion({ system: 'You are helpful.', prompt: 'hi' })
    assert.strictEqual(completion.ok, true, JSON.stringify(completion.failures))
    assert.strictEqual(completion.text, 'hello from the stubbed provider')
    assert.strictEqual(completion.model, 'gpt-4o-mini')
    assert.deepStrictEqual(completion.usage, { inputTokens: 1000, outputTokens: 500 })
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv(savedEnv)
  }
})

test('analytics-accuracy: chatCompletion with no usage reported reads nulls, not zeros', async () => {
  const originalFetch = globalThis.fetch
  const savedEnv = isolateOpenAiKey()
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: 'no usage here' } }] }),
    text: async () => '{"choices":[{"message":{"content":"no usage here"}}]}',
  })
  try {
    const completion = await realLlm.chatCompletion({ system: 'You are helpful.', prompt: 'hi' })
    assert.strictEqual(completion.ok, true, JSON.stringify(completion.failures))
    assert.deepStrictEqual(completion.usage, { inputTokens: null, outputTokens: null })
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv(savedEnv)
  }
})

test('analytics-accuracy: recordCompletionCall prices real counts and leaves silent calls unknown', async () => {
  const runId = await seedRun({
    steps: [{ name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 200 }],
  })
  const id = await recordCompletionCall(dbFake.__db, {
    userId: jwtFake.USER_A_ID,
    runId: String(runId),
    agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    provider: 'openai',
    model: 'gpt-4o-mini',
    usage: { inputTokens: 2000000, outputTokens: 500000 },
    durationMs: 200,
  })
  assert.ok(typeof id === 'string' && id.length > 0, `expected a row id, got ${id}`)
  // 2M in (0.30) + 0.5M out (0.30) = 0.60.
  const { body } = await getAnalytics()
  assert.strictEqual(body.cost.totalEstimatedUsd, 0.6, JSON.stringify(body.cost))
  assert.strictEqual(body.cost.knownCostRuns, 1)
  assert.strictEqual(body.cost.unknownCostRuns, 0)
  assert.strictEqual(body.runs[0].estimatedCostUsd, 0.6)
  assert.strictEqual(body.runs[0].tokensKnown, true)

  // A second run whose provider reported nothing: recorded with
  // nulls, cost honestly unknown — never a guessed number.
  const silentRunId = await seedRun({
    steps: [{ name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 100 }],
  })
  const silentId = await recordCompletionCall(dbFake.__db, {
    userId: jwtFake.USER_A_ID,
    runId: String(silentRunId),
    agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    provider: 'openai',
    model: 'gpt-4o-mini',
    usage: { inputTokens: null, outputTokens: null },
    durationMs: 100,
  })
  assert.ok(typeof silentId === 'string' && silentId.length > 0)
  const { body: after } = await getAnalytics()
  assert.strictEqual(after.cost.totalEstimatedUsd, 0.6, JSON.stringify(after.cost))
  assert.strictEqual(after.cost.knownCostRuns, 1)
  assert.strictEqual(after.cost.unknownCostRuns, 1)
})

test('analytics-accuracy: recordCompletionCall never fails the caller and skips guests', async () => {
  // Guest runs record nothing.
  assert.strictEqual(
    await recordCompletionCall(dbFake.__db, {
      userId: 'guest',
      runId: null,
      agentId: null,
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
    null,
  )
  // A persistence failure returns null instead of throwing: the run
  // must complete even when recording is down. A null db handle
  // cannot insert, so it exercises exactly that path.
  assert.strictEqual(
    await recordCompletionCall(null, {
      userId: jwtFake.USER_A_ID,
      runId: null,
      agentId: null,
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
    null,
  )
})

test('analytics-accuracy: captured usage flows end to end — stubbed provider to priced cost', async () => {
  const runId = await seedRun({
    steps: [{ name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 200 }],
  })
  const originalFetch = globalThis.fetch
  const savedEnv = isolateOpenAiKey()
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: 'answer' } }],
      usage: { prompt_tokens: 1000000, completion_tokens: 1000000 },
    }),
    text: async () => '{"choices":[{"message":{"content":"answer"}}]}',
  })
  try {
    // This is exactly what the run paths do once wired: take the
    // usage off the completion and hand it to recordCompletionCall.
    const completion = await realLlm.chatCompletion({ system: 'You are helpful.', prompt: 'hi' })
    assert.strictEqual(completion.ok, true, JSON.stringify(completion.failures))
    const id = await recordCompletionCall(dbFake.__db, {
      userId: jwtFake.USER_A_ID,
      runId: String(runId),
      agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      provider: completion.provider,
      model: completion.model,
      usage: completion.usage,
      durationMs: 200,
    })
    assert.ok(typeof id === 'string' && id.length > 0)
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv(savedEnv)
  }
  // gpt-4o-mini: 1M in (0.15) + 1M out (0.60) = 0.75.
  const { body } = await getAnalytics()
  assert.strictEqual(body.cost.totalEstimatedUsd, 0.75, JSON.stringify(body.cost))
  assert.strictEqual(body.cost.knownCostRuns, 1)
  assert.strictEqual(body.cost.unknownCostRuns, 0)
})

if (require.main === module) {
  run()
}
