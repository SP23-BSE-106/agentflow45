/**
 * AF-017 — analytics API: run stats, the row-25 label fix, ownership.
 *
 * Fixed behaviour under test:
 * - GET /api/analytics returns totals / per-agent totals / a daily
 *   series / slowest and most-failed steps, all computed from the
 *   caller's own persisted `workflow_runs` rows — no second truth.
 * - The runs in the response carry their REAL status label: a
 *   completed run reads "Success", a cancelled run "Cancelled", a
 *   paused run "Paused" — three distinct labels (lane-2 row 25: the
 *   page used to read every non-failed row as "Success"). The label
 *   mapping itself (`labelForRunStatus`) is unit-tested here too,
 *   including the collapsed `in-progress` display status the
 *   existing `/api/agents/runs` feed returns.
 * - Ownership: user B's runs never appear in user A's analytics, a
 *   guest sees empty state, and a bad session is a 401.
 *
 * Runs standalone (`node tests/phase3/cases/analytics.cjs`) and via
 * run.cjs (the coordinator registers this file at merge). No live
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
const agentRuns = require('@/app/api/agents/runs/handler')
const { labelForRunStatus } = require('@/lib/analytics/runStatus')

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
    createdAt: new Date(),
    ...overrides,
  }
  const result = await db.collection('workflow_runs').insertOne(doc)
  return result.insertedId
}

async function getAnalytics(token = 'tok-user-a', query = '') {
  jwtFake.__setToken(token)
  const res = await analytics.GET(req(`http://localhost:3000/api/analytics${query}`, { method: 'GET' }))
  return { res, body: await readJson(res) }
}

test('analytics: completed, cancelled and paused runs carry three distinct labels', async () => {
  await seedRun({ status: 'completed', agentName: 'Done agent' })
  await seedRun({ status: 'cancelled', agentName: 'Stopped agent' })
  await seedRun({ status: 'paused', agentName: 'Waiting agent' })
  const { res, body } = await getAnalytics()
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.runs.length, 3, JSON.stringify(body.runs))
  const byAgent = new Map(body.runs.map((r) => [r.agentName, r]))
  assert.strictEqual(byAgent.get('Done agent').label, 'Success')
  assert.strictEqual(byAgent.get('Stopped agent').label, 'Cancelled')
  assert.strictEqual(byAgent.get('Waiting agent').label, 'Paused')
  // The labels are three distinct strings — the row-25 bug (every
  // non-failed row reading "Success") is gone.
  const labels = new Set(body.runs.map((r) => r.label))
  assert.strictEqual(labels.size, 3, `expected 3 distinct labels, got ${[...labels]}`)
  assert.strictEqual(byAgent.get('Done agent').status, 'completed')
  assert.strictEqual(byAgent.get('Waiting agent').status, 'paused')
})

test('analytics: labelForRunStatus maps every stored and display status', () => {
  assert.deepStrictEqual(labelForRunStatus('success'), { label: 'Success', lamp: 'lamp-ok' })
  assert.deepStrictEqual(labelForRunStatus('completed'), { label: 'Success', lamp: 'lamp-ok' })
  assert.deepStrictEqual(labelForRunStatus('failed'), { label: 'Failed', lamp: 'lamp-danger' })
  assert.deepStrictEqual(labelForRunStatus('cancelled'), { label: 'Cancelled', lamp: 'lamp-retired' })
  assert.deepStrictEqual(labelForRunStatus('paused'), { label: 'Paused', lamp: 'lamp-paused' })
  assert.deepStrictEqual(labelForRunStatus('running'), { label: 'Running', lamp: 'lamp-beta' })
  assert.deepStrictEqual(labelForRunStatus('queued'), { label: 'Queued', lamp: 'lamp-soon' })
  // The collapsed display status the runs feed returns: honest, and
  // never a success.
  assert.deepStrictEqual(labelForRunStatus('in-progress'), { label: 'In progress', lamp: 'lamp-beta' })
  assert.strictEqual(labelForRunStatus(undefined).label, 'In progress')
  assert.strictEqual(labelForRunStatus('weird-status').label, 'In progress')
})

test('analytics: the existing runs feed still collapses to display statuses (page data source)', async () => {
  await seedRun({ status: 'completed' })
  await seedRun({ status: 'cancelled' })
  await seedRun({ status: 'paused' })
  jwtFake.__setToken('tok-user-a')
  const res = await agentRuns.GET(req('http://localhost:3000/api/agents/runs', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  const statuses = body.runs.map((r) => r.status).sort()
  assert.deepStrictEqual(statuses, ['cancelled', 'in-progress', 'success'])
  // The page maps those through labelForRunStatus, so they render as
  // Success / Cancelled / In progress — distinct, and only the truly
  // successful row reads as a success.
  const labels = body.runs.map((r) => labelForRunStatus(r.status).label).sort()
  assert.deepStrictEqual(labels, ['Cancelled', 'In progress', 'Success'])
})

test('analytics: totals count every outcome, sessions apart, exec-only mean', async () => {
  await seedRun({ status: 'success', durationMs: 100, agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa', agentName: 'A1' })
  await seedRun({ status: 'completed', durationMs: 200, agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa', agentName: 'A1' })
  await seedRun({ status: 'failed', durationMs: 300, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  await seedRun({ status: 'cancelled', durationMs: 400, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  await seedRun({ status: 'running', durationMs: 500, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  await seedRun({ kind: 'session', status: 'success', durationMs: 9999, agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa', agentName: 'A1' })
  const { res, body } = await getAnalytics()
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.totals.total, 6)
  assert.strictEqual(body.totals.execTotal, 5)
  assert.strictEqual(body.totals.sessions, 1)
  assert.strictEqual(body.totals.succeeded, 2)
  assert.strictEqual(body.totals.failed, 1)
  assert.strictEqual(body.totals.cancelled, 1)
  assert.strictEqual(body.totals.inProgress, 1)
  // Mean over decided runs WITH a real duration only (R6(a)): one of
  // the five exec runs has no duration, so it contributes nothing —
  // (100+200+300+400)/4 = 250, not (100+200+300+400+500)/5 = 300.
  assert.strictEqual(body.totals.avgDurationMs, 250)
  assert.strictEqual(body.totals.successRate, 2 / 5)
})

test('analytics: per-agent totals are per agent, most runs first', async () => {
  await seedRun({ status: 'success', durationMs: 100, agentId: 'aaaaaaaaaaaaaaaaaaaaaaaa', agentName: 'A1' })
  await seedRun({ status: 'failed', durationMs: 300, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  await seedRun({ status: 'failed', durationMs: 300, agentId: 'bbbbbbbbbbbbbbbbbbbbbbbb', agentName: 'A2' })
  const { body } = await getAnalytics()
  assert.strictEqual(body.byAgent.length, 2, JSON.stringify(body.byAgent))
  assert.strictEqual(body.byAgent[0].agentName, 'A2')
  assert.strictEqual(body.byAgent[0].total, 2)
  assert.strictEqual(body.byAgent[0].failed, 2)
  assert.strictEqual(body.byAgent[0].successRate, 0)
  assert.strictEqual(body.byAgent[1].agentName, 'A1')
  assert.strictEqual(body.byAgent[1].succeeded, 1)
  assert.strictEqual(body.byAgent[1].successRate, 1)
})

test('analytics: daily series groups by UTC date, empty days stay zero', async () => {
  const now = new Date()
  const today = now.toISOString().slice(0, 10)
  const yesterday = new Date(now.getTime() - 86400000).toISOString().slice(0, 10)
  await seedRun({ status: 'success', createdAt: new Date(now.getTime() - 86400000) })
  await seedRun({ status: 'failed', createdAt: new Date(now.getTime() - 86400000) })
  await seedRun({ status: 'success', createdAt: now })
  const { body } = await getAnalytics('tok-user-a', '?days=2')
  assert.strictEqual(body.daily.length, 2, JSON.stringify(body.daily))
  const [day1, day2] = body.daily
  assert.strictEqual(day1.date, yesterday)
  assert.strictEqual(day1.total, 2)
  assert.strictEqual(day1.succeeded, 1)
  assert.strictEqual(day1.failed, 1)
  assert.strictEqual(day2.date, today)
  assert.strictEqual(day2.total, 1)
  assert.strictEqual(day2.succeeded, 1)
})

test('analytics: slowest steps by average duration, most-failed steps by count', async () => {
  await seedRun({
    status: 'success',
    steps: [
      { name: 'Answer', type: 'llm', status: 'ok', summary: 'ok', durationMs: 900 },
      { name: 'Fetch', type: 'rag', status: 'ok', summary: 'ok', durationMs: 100 },
    ],
  })
  await seedRun({
    status: 'failed',
    steps: [
      { name: 'Answer', type: 'llm', status: 'failed', summary: 'bad', durationMs: 100, error: 'nope' },
      { name: 'Fetch', type: 'rag', status: 'failed', summary: 'bad', durationMs: 50, error: 'nope' },
      { name: 'Notify', type: 'http', status: 'failed', summary: 'bad', durationMs: 10, error: 'nope' },
    ],
  })
  const { body } = await getAnalytics()
  assert.strictEqual(body.slowestSteps[0].name, 'Answer')
  assert.strictEqual(body.slowestSteps[0].avgDurationMs, 500)
  assert.strictEqual(body.slowestSteps[0].calls, 2)
  // All three steps failed once; the tie breaks on failure rate, so
  // Notify (1 failure in 1 call) leads Answer and Fetch (1 in 2).
  assert.strictEqual(body.mostFailedSteps[0].name, 'Notify')
  assert.strictEqual(body.mostFailedSteps[0].failures, 1)
  assert.strictEqual(body.mostFailedSteps[0].failureRate, 1)
  assert.strictEqual(body.mostFailedSteps.length, 3, JSON.stringify(body.mostFailedSteps))
})

test('analytics: user B runs never appear in user A analytics', async () => {
  await seedRun({ status: 'success', userId: jwtFake.USER_B_ID })
  await seedRun({ status: 'failed', userId: jwtFake.USER_B_ID })
  await seedRun({ status: 'success' })
  const { body } = await getAnalytics('tok-user-a')
  assert.strictEqual(body.totals.total, 1, JSON.stringify(body.totals))
  assert.strictEqual(body.totals.succeeded, 1)
  assert.strictEqual(body.runs.length, 1)
})

test('analytics: guest sees empty state, bad session is a 401', async () => {
  await seedRun({ status: 'success' })
  jwtFake.__setToken(null)
  const guestRes = await analytics.GET(req('http://localhost:3000/api/analytics', { method: 'GET' }))
  const guestBody = await readJson(guestRes)
  assert.strictEqual(guestRes.status, 200, JSON.stringify(guestBody))
  assert.strictEqual(guestBody.guest, true)
  assert.strictEqual(guestBody.totals.total, 0)
  assert.deepStrictEqual(guestBody.runs, [])
  jwtFake.__setToken('tok-nope')
  const badRes = await analytics.GET(req('http://localhost:3000/api/analytics', { method: 'GET' }))
  assert.strictEqual(badRes.status, 401, JSON.stringify(await readJson(badRes)))
})

test('analytics: empty workspace returns zeros, never an error', async () => {
  const { res, body } = await getAnalytics()
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.totals.total, 0)
  assert.strictEqual(body.totals.avgDurationMs, null)
  assert.strictEqual(body.totals.successRate, null)
  assert.deepStrictEqual(body.byAgent, [])
  assert.strictEqual(body.daily.length, 30)
  assert.ok(body.daily.every((d) => d.total === 0))
  assert.deepStrictEqual(body.slowestSteps, [])
  assert.deepStrictEqual(body.mostFailedSteps, [])
})

if (require.main === module) {
  run()
}
