/**
 * AF-017 — cost tracking: estimates, unknown tokens, guardrails.
 *
 * Fixed behaviour under test:
 * - A model call recorded with real token counts is priced from the
 *   labelled rate table (tokens x rate); the arithmetic is asserted
 *   exactly, so a rate change breaks this test on purpose.
 * - A run with no recorded call costs "unknown" — its tokens were
 *   never reported, and this lane never invents them. A model with
 *   no rate entry costs "unknown" too, never another model's rate.
 * - Cost flags are report-only: runs over the threshold are listed,
 *   never blocked, and the top-5 most expensive runs carry their
 *   step breakdown.
 * - Recording is ownership-checked: a call for another user's run
 *   is a 404, a guest cannot record at all.
 * - `getCostSummaryForBilling` (the AF-020 read) returns the same
 *   user-scoped totals the API does.
 *
 * Runs standalone (`node tests/phase3/cases/analytics-cost.cjs`) and
 * via run.cjs (the coordinator registers this file at merge). No live
 * provider calls. No key material anywhere below.
 */
'use strict'

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const { test, run, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const analytics = require('@/app/api/analytics/handler')
const { estimateModelCallCost, MODEL_RATES } = require('@/lib/analytics/cost')
const { getCostSummaryForBilling } = require('@/lib/analytics/store')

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
    durationMs: 300,
    provider: 'openai',
    model: 'gpt-4o-mini',
    error: null,
    createdAt: new Date(),
    ...overrides,
  }
  const result = await db.collection('workflow_runs').insertOne(doc)
  return result.insertedId
}

async function postModelCall(token, body) {
  jwtFake.__setToken(token)
  const res = await analytics.POST(
    req('http://localhost:3000/api/analytics/model-calls', { method: 'POST', body }),
  )
  return { res, body: await readJson(res) }
}

async function getAnalytics(token = 'tok-user-a', query = '') {
  jwtFake.__setToken(token)
  const res = await analytics.GET(req(`http://localhost:3000/api/analytics${query}`, { method: 'GET' }))
  return { res, body: await readJson(res) }
}

test('analytics-cost: estimate is tokens x labelled rate, unknown stays null', () => {
  // gpt-4o-mini: 0.15 in / 0.60 out per 1M — 1M + 1M = 0.75 exactly.
  assert.ok(MODEL_RATES['gpt-4o-mini'], 'rate table must carry the registry models')
  assert.strictEqual(
    estimateModelCallCost({ model: 'gpt-4o-mini', inputTokens: 1000000, outputTokens: 1000000 }),
    0.75,
  )
  assert.strictEqual(
    estimateModelCallCost({ model: 'gpt-4o-mini', inputTokens: 2000000, outputTokens: 500000 }),
    0.6,
  )
  // No rate entry, no estimate — never another model's rate.
  assert.strictEqual(
    estimateModelCallCost({ model: 'some-future-model', inputTokens: 1000000, outputTokens: 1000000 }),
    null,
  )
  // Tokens not reported, cost unknown — never invented.
  assert.strictEqual(
    estimateModelCallCost({ model: 'gpt-4o-mini', inputTokens: null, outputTokens: 1000000 }),
    null,
  )
  assert.strictEqual(estimateModelCallCost({ model: null, inputTokens: 1, outputTokens: 1 }), null)
})

test('analytics-cost: recorded call with real tokens is priced; derived call is not', async () => {
  const runId = await seedRun({
    steps: [{ name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 200 }],
  })
  const { res, body } = await postModelCall('tok-user-a', {
    runId: String(runId),
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputTokens: 2000000,
    outputTokens: 500000,
    durationMs: 200,
  })
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.ok, true)
  const { body: stats } = await getAnalytics()
  assert.strictEqual(stats.cost.totalEstimatedUsd, 0.6, JSON.stringify(stats.cost))
  assert.strictEqual(stats.cost.knownCostRuns, 1)
  assert.strictEqual(stats.cost.unknownCostRuns, 0)
  assert.strictEqual(stats.cost.estimated, true)
  assert.ok(typeof stats.cost.ratesNote === 'string' && stats.cost.ratesNote.length > 0)
  assert.strictEqual(stats.runs[0].estimatedCostUsd, 0.6)
  assert.strictEqual(stats.runs[0].tokensKnown, true)
})

test('analytics-cost: a run with no recorded call costs unknown, honestly', async () => {
  await seedRun({
    steps: [{ name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 200 }],
  })
  const { body } = await getAnalytics()
  assert.strictEqual(body.cost.totalEstimatedUsd, 0)
  assert.strictEqual(body.cost.knownCostRuns, 0)
  assert.strictEqual(body.cost.unknownCostRuns, 1)
  assert.strictEqual(body.runs[0].estimatedCostUsd, null)
  assert.strictEqual(body.runs[0].tokensKnown, false)
})

test('analytics-cost: a model with no rate entry costs unknown', async () => {
  const runId = await seedRun({ model: 'some-future-model' })
  await postModelCall('tok-user-a', {
    runId: String(runId),
    provider: 'custom',
    model: 'some-future-model',
    inputTokens: 1000000,
    outputTokens: 1000000,
    durationMs: 100,
  })
  const { body } = await getAnalytics()
  assert.strictEqual(body.cost.totalEstimatedUsd, 0)
  assert.strictEqual(body.cost.unknownCostRuns, 1)
  assert.strictEqual(body.runs[0].estimatedCostUsd, null)
})

test('analytics-cost: threshold flags the expensive run; top runs carry steps', async () => {
  const runId = await seedRun({
    agentName: 'Pricey agent',
    steps: [
      { name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 200 },
      { name: 'Fetch', type: 'rag', status: 'ok', summary: 'ok', durationMs: 50 },
    ],
  })
  await postModelCall('tok-user-a', {
    runId: String(runId),
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputTokens: 2000000,
    outputTokens: 2000000,
    durationMs: 200,
  })
  // 2M in (0.30) + 2M out (1.20) = 1.50 — over the default $1 flag.
  const { body } = await getAnalytics()
  assert.strictEqual(body.cost.thresholdUsd, 1)
  assert.strictEqual(body.cost.flagged.length, 1, JSON.stringify(body.cost.flagged))
  assert.strictEqual(body.cost.flagged[0].estimatedCostUsd, 1.5)
  assert.strictEqual(body.cost.topRuns.length, 1)
  assert.strictEqual(body.cost.topRuns[0].estimatedCostUsd, 1.5)
  assert.deepStrictEqual(
    body.cost.topRuns[0].steps.map((s) => s.name),
    ['Answer', 'Fetch'],
  )
  // A higher threshold clears the flag — report-only, nothing blocked.
  const { body: raised } = await getAnalytics('tok-user-a', '?costThresholdUsd=2')
  assert.strictEqual(raised.cost.flagged.length, 0)
  assert.strictEqual(raised.cost.thresholdUsd, 2)
})

test('analytics-cost: recording is validated and ownership-checked', async () => {
  const ownRun = await seedRun()
  const otherRun = await seedRun({ userId: jwtFake.USER_B_ID, agentName: 'B agent' })

  // Missing model.
  const missing = await postModelCall('tok-user-a', { provider: 'openai', inputTokens: 1, outputTokens: 1 })
  assert.strictEqual(missing.res.status, 400, JSON.stringify(missing.body))

  // Negative tokens.
  const negative = await postModelCall('tok-user-a', {
    runId: String(ownRun),
    model: 'gpt-4o-mini',
    inputTokens: -5,
    outputTokens: 1,
  })
  assert.strictEqual(negative.res.status, 400, JSON.stringify(negative.body))

  // Another user's run.
  const foreign = await postModelCall('tok-user-a', {
    runId: String(otherRun),
    model: 'gpt-4o-mini',
    inputTokens: 10,
    outputTokens: 10,
  })
  assert.strictEqual(foreign.res.status, 404, JSON.stringify(foreign.body))

  // Not a run id at all.
  const badId = await postModelCall('tok-user-a', {
    runId: 'not-an-id',
    model: 'gpt-4o-mini',
    inputTokens: 10,
    outputTokens: 10,
  })
  assert.strictEqual(badId.res.status, 400, JSON.stringify(badId.body))

  // Guest cannot record.
  jwtFake.__setToken(null)
  const guestRes = await analytics.POST(
    req('http://localhost:3000/api/analytics/model-calls', {
      method: 'POST',
      body: { model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 10 },
    }),
  )
  assert.strictEqual(guestRes.status, 401, JSON.stringify(await readJson(guestRes)))

  // A call with no token counts is still recorded — with nulls.
  const noTokens = await postModelCall('tok-user-a', {
    runId: String(ownRun),
    model: 'gpt-4o-mini',
    durationMs: 50,
  })
  assert.strictEqual(noTokens.res.status, 201, JSON.stringify(noTokens.body))
  const { body } = await getAnalytics()
  assert.strictEqual(body.cost.unknownCostRuns, 1)
})

test('analytics-cost: billing read returns the same user-scoped totals', async () => {
  const runId = await seedRun()
  await seedRun({ userId: jwtFake.USER_B_ID, agentName: 'B agent' })
  await postModelCall('tok-user-a', {
    runId: String(runId),
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputTokens: 1000000,
    outputTokens: 1000000,
    durationMs: 100,
  })
  const summary = await getCostSummaryForBilling(dbFake.__db, jwtFake.USER_A_ID)
  assert.strictEqual(summary.userId, jwtFake.USER_A_ID)
  assert.strictEqual(summary.totalEstimatedUsd, 0.75, JSON.stringify(summary))
  assert.strictEqual(summary.knownCostRuns, 1)
  assert.strictEqual(summary.unknownCostRuns, 0)
  assert.strictEqual(summary.estimated, true)
  assert.strictEqual(summary.byAgent.length, 1)
  // User B's run is not in A's billing totals.
  const summaryB = await getCostSummaryForBilling(dbFake.__db, jwtFake.USER_B_ID)
  assert.strictEqual(summaryB.totalEstimatedUsd, 0)
  assert.strictEqual(summaryB.unknownCostRuns, 1)
})

if (require.main === module) {
  run()
}
