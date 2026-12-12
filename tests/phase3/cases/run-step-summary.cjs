/**
 * Run step summary tests (Lane A, run-step-summary contract S1 + S4).
 *
 * Handler-direct, through the phase-3 require hook (fake DB, fake JWT,
 * fake LLM). Key material below is all placeholder test fixtures — no
 * real key ever appears here — and every assertion that touches a stored
 * step also asserts the full fixture value never leaks out (only the
 * last 4 may appear, as the trace allows).
 *
 * What is covered:
 * - (a) The string-executor path (runWorkflow, legacy graph) stores one
 *   step per executed node, in order, with name/type/status/durationMs
 *   and a bounded summary.
 * - (b) A validation-failure run records its failed step honestly
 *   (status 'failed', no fake success).
 * - (c) The item-executor path (runWorkflow with a registry node, and
 *   executeWorkflowItems directly) stores steps at finish; a node that
 *   throws records a failed step carrying its error reason.
 * - (d) POST /api/agents/runs accepts an optional steps array and stores
 *   it trimmed (500 chars/step) and scrubbed, capped at 200 steps; a
 *   POST without steps stores no steps field (legacy shape).
 * - (e) toStoredSteps scrubs the run's exact secret values, keeps the
 *   failure last-4, drops non-whitelisted failure fields, and treats
 *   missing/non-array input as no steps.
 * - (f) A legacy run row without steps is untouched by a new run.
 *
 * What is NOT covered here, honestly: the engine-throw insert in
 * runWorkflow (steps: []) — no phase-3 fake makes executeWorkflow
 * throw, so that insert is code-reviewed only; and live provider
 * answers (the merge-time live proof P1–P4 runs those against a
 * throwaway server). No HTTP test can observe them, so that behaviour
 * is NOT_TESTED at this level.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')
const {
  toStoredSteps,
  normalizeStoredSteps,
  MAX_STEP_SUMMARY_CHARS,
  MAX_STEPS_PER_RUN,
} = require('@/lib/mongo/workflowRun')
const agentRuns = require('@/app/api/agents/runs/handler')

/** trigger → llm → output (legacy only, so runWorkflow takes the string path). */
function legacyGraph() {
  return {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } },
      { id: 'l', name: 'AI step', type: 'llm', description: '', config: { systemPrompt: 'Answer briefly.' }, position: { x: 100, y: 0 } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'l' },
      { id: 'e2', source: 'l', target: 'o' },
    ],
  }
}

/** trigger → code → llm → output (the code node forces the item-executor path). */
function itemGraph(code) {
  return {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } },
      { id: 'c', name: 'Pass', type: 'code', description: '', config: { code }, position: { x: 50, y: 0 } },
      { id: 'l', name: 'AI step', type: 'llm', description: '', config: { systemPrompt: 'Answer briefly.' }, position: { x: 100, y: 0 } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'c' },
      { id: 'e2', source: 'c', target: 'l' },
      { id: 'e3', source: 'l', target: 'o' },
    ],
  }
}

async function seedAgent(workflow) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'RSS run agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

async function latestRun() {
  const rows = await dbFake.__db.collection('workflow_runs').find({}).sort({ createdAt: -1 }).toArray()
  return rows[0]
}

test('rss S1: the string path stores one step per executed node, in order', async () => {
  const agentId = await seedAgent(legacyGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  assert.ok(Array.isArray(result.trace) && result.trace.length === 3, `expected a 3-step trace, got ${JSON.stringify(result.trace)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.status, 'success', `row status is not success: ${row.status}`)
  assert.ok(Array.isArray(row.steps), 'the run row carries no steps array')
  assert.strictEqual(row.steps.length, result.trace.length, `stored ${row.steps.length} steps for a ${result.trace.length}-step trace`)
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    result.trace.map((s) => s.name),
    'stored steps are not in trace order',
  )
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Start', 'AI step', 'Answer'],
    `wrong step names: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  for (const step of row.steps) {
    assert.strictEqual(step.status, 'ok', `step ${step.name} is not ok: ${JSON.stringify(step)}`)
    assert.strictEqual(typeof step.durationMs, 'number', `step ${step.name} has no numeric durationMs`)
    assert.ok(step.durationMs >= 0, `step ${step.name} has a negative durationMs`)
    assert.ok(typeof step.summary === 'string', `step ${step.name} has no summary string`)
    assert.ok(step.summary.length <= MAX_STEP_SUMMARY_CHARS, `step ${step.name} summary exceeds ${MAX_STEP_SUMMARY_CHARS} chars`)
    assert.ok(!('items' in step), `step ${step.name} stored raw node items`)
  }
  const llmStep = row.steps.find((s) => s.name === 'AI step')
  // The dispatcher's summary names the answering provider, not the
  // answer text itself (that lives on the run's output field).
  assert.ok(llmStep.summary.includes('test-provider'), `LLM step summary does not name its provider: ${llmStep.summary}`)
  assert.ok(String(row.output).includes('TEST-LLM-ANSWER'), 'the run output does not carry the LLM answer')
})

test('rss S1: a validation-failure run records its failed step honestly', async () => {
  const graph = legacyGraph()
  graph.nodes.splice(1, 0, {
    id: 'bad-cond', name: 'Bad check', type: 'condition', description: '',
    config: { field: 'bogus', operator: '==', value: 'x' },
    position: { x: 50, y: 0 },
  })
  const agentId = await seedAgent(graph)
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, false, 'a validation-failure run must not report ok')

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.status, 'failed', `row status is not failed: ${row.status}`)
  assert.ok(Array.isArray(row.steps) && row.steps.length === 1, `expected one stored validation step, got ${JSON.stringify(row.steps)}`)
  const step = row.steps[0]
  assert.strictEqual(step.status, 'failed', `validation step is not failed: ${JSON.stringify(step)}`)
  assert.strictEqual(step.type, 'validation', `validation step has the wrong type: ${step.type}`)
  assert.ok(step.summary.includes('Condition'), `validation step does not name the failure: ${step.summary}`)
  assert.ok(step.summary.length <= MAX_STEP_SUMMARY_CHARS, 'validation summary exceeds the cap')
})

test('rss S1: the item path via runWorkflow stores steps at finish', async () => {
  const agentId = await seedAgent(itemGraph('return items;'))
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.status, 'success', `row status is not success: ${row.status}`)
  assert.ok(Array.isArray(row.steps), 'the item-path run row carries no steps array')
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Start', 'Pass', 'AI step', 'Answer'],
    `wrong item-path step names: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  assert.ok(row.steps.every((s) => s.status === 'ok'), 'not every item-path step is ok')
  assert.ok(row.steps.every((s) => s.summary.length <= MAX_STEP_SUMMARY_CHARS), 'an item-path summary exceeds the cap')
})

test('rss S1: a throwing node records a failed step with its error reason', async () => {
  const result = await executeWorkflowItems(
    itemGraph("throw new Error('rss-boom-42')"),
    [itemFromText('Hello.')],
    { userId: jwtFake.USER_A_ID },
  )
  assert.strictEqual(result.status, 'error', `throwing run did not fail: ${JSON.stringify(result.nodeResults)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.status, 'error', `row status is not error: ${row.status}`)
  assert.ok(Array.isArray(row.steps) && row.steps.length >= 2, `expected at least the trigger + failed steps, got ${JSON.stringify(row.steps)}`)
  const failed = row.steps.find((s) => s.status === 'failed')
  assert.ok(failed, `no failed step was stored: ${JSON.stringify(row.steps)}`)
  assert.strictEqual(failed.name, 'Pass', `the wrong step is marked failed: ${failed.name}`)
  assert.ok(
    (failed.error || '').includes('rss-boom-42'),
    `the failed step does not carry its reason: ${JSON.stringify(failed)}`,
  )
  assert.ok(!row.steps.some((s) => s.name === 'AI step' && s.status === 'ok'), 'a step after the failure must not be recorded ok')
})

test('rss S1+S4: POST /api/agents/runs stores client steps trimmed, capped and scrubbed', async () => {
  jwtFake.__setToken('tok-user-a')
  const steps = []
  for (let i = 0; i < 205; i++) {
    steps.push({ nodeId: `n${i}`, name: `Step ${i}`, type: 'llm', status: 'ok', durationMs: i, summary: `summary ${i}` })
  }
  steps[0].summary = 'x'.repeat(2000)
  steps[1].summary = 'tried key sk-test-rss-fake-abcdefghij1234 and failed'
  steps[1].status = 'failed'
  steps[1].error = 'bad key sk-test-rss-fake-abcdefghij1234 rejected'

  const res = await agentRuns.POST(
    req('http://localhost:3000/api/agents/runs', {
      body: { input: 'hi', output: 'hello', status: 'success', steps },
    }),
  )
  assert.strictEqual(res.status, 201, `POST did not record: ${JSON.stringify(await readJson(res))}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.ok(Array.isArray(row.steps), 'the POST row carries no steps array')
  assert.strictEqual(row.steps.length, MAX_STEPS_PER_RUN, `expected the ${MAX_STEPS_PER_RUN}-step cap, got ${row.steps.length}`)
  assert.strictEqual(row.steps[0].summary.length, MAX_STEP_SUMMARY_CHARS, 'the over-long summary was not trimmed to the cap')
  assert.strictEqual(row.steps[199].name, 'Step 199', 'steps past the cap were not dropped in order')
  assert.ok(!JSON.stringify(row.steps).includes('sk-test-rss-fake-abcdefghij1234'), 'the fixture key-shaped token leaked into stored steps')
  assert.ok(row.steps[1].summary.includes('[redacted]'), `the key-shaped token was not redacted: ${row.steps[1].summary}`)
  assert.strictEqual(row.steps[1].status, 'failed', 'the failed client step lost its status')
  assert.ok(row.steps[1].error.includes('[redacted]'), `the error field was not scrubbed: ${row.steps[1].error}`)
})

test('rss S1: POST /api/agents/runs without steps stores no steps field', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await agentRuns.POST(
    req('http://localhost:3000/api/agents/runs', {
      body: { input: 'hi', output: 'hello', status: 'success' },
    }),
  )
  assert.strictEqual(res.status, 201, `POST did not record: ${JSON.stringify(await readJson(res))}`)
  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.ok(!('steps' in row), 'a POST without steps must not invent a steps field')
})

test('rss S4: toStoredSteps scrubs exact run secrets, keeps last-4, drops extra failure fields', async () => {
  const secret = 'test-rss-exact-secret-9999'
  const stored = toStoredSteps(
    [
      {
        nodeId: 'n1', name: 'LLM', type: 'llm', ok: false, durationMs: 7,
        summary: `provider said the key ${secret} is bad`,
        error: `rejected ${secret} outright`,
        failures: [
          { provider: 'google', status: 401, message: `bad key ${secret} here`, model: 'm1', source: 'stored', keyLast4: '9999' },
          // A failure entry carrying a raw key-shaped field must not smuggle it in.
          { provider: 'x', message: 'm', key: 'test-rss-extra-secret-7777' },
        ],
      },
      { nodeId: 'n2', name: 'Later', type: 'output', status: 'skipped', durationMs: 0, summary: '' },
    ],
    [secret],
  )
  assert.strictEqual(stored.length, 2, `expected 2 stored steps, got ${stored.length}`)
  const json = JSON.stringify(stored)
  assert.ok(!json.includes(secret), 'the exact run secret leaked into stored steps')
  assert.ok(!json.includes('test-rss-extra-secret-7777'), 'a non-whitelisted failure field leaked into stored steps')
  assert.ok(stored[0].summary.includes('[redacted]'), `the summary was not redacted: ${stored[0].summary}`)
  assert.ok(stored[0].error.includes('[redacted]'), `the error was not redacted: ${stored[0].error}`)
  assert.strictEqual(stored[0].status, 'failed', 'ok:false did not map to failed')
  assert.strictEqual(stored[0].failures[0].keyLast4, '9999', 'the failure last-4 was dropped')
  assert.strictEqual(stored[0].failures[0].message.includes('[redacted]'), true, 'the failure message was not redacted')
  assert.ok(!('key' in stored[0].failures[1]), 'a non-whitelisted failure field was kept')
  assert.strictEqual(stored[1].status, 'skipped', 'an explicit skipped status was not kept')

  // Missing / malformed input is "no steps", never a throw.
  assert.deepStrictEqual(toStoredSteps(undefined), [], 'undefined steps must map to []')
  assert.deepStrictEqual(toStoredSteps(null), [], 'null steps must map to []')
  assert.deepStrictEqual(normalizeStoredSteps('nope'), [], 'non-array client steps must map to []')
  assert.deepStrictEqual(normalizeStoredSteps(undefined), [], 'undefined client steps must map to []')
  const many = Array.from({ length: 250 }, (_, i) => ({ nodeId: `n${i}`, name: `S${i}`, type: 'llm', ok: true, durationMs: 1, summary: 's' }))
  assert.strictEqual(toStoredSteps(many).length, MAX_STEPS_PER_RUN, 'the per-run step cap was not applied')
})

test('rss S1: a legacy row without steps is untouched by a new run', async () => {
  const legacyId = new ObjectId()
  await dbFake.__db.collection('workflow_runs').insertOne({
    _id: legacyId,
    userId: jwtFake.USER_A_ID,
    kind: 'exec',
    agentId: null,
    agentName: 'Old agent',
    status: 'success',
    input: 'old question',
    output: 'old answer',
    sourceCount: 0,
    durationMs: 42,
    provider: null,
    model: null,
    createdAt: new Date('2026-11-20T00:00:00.000Z'),
  })

  const agentId = await seedAgent(legacyGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error}`)

  const legacy = await dbFake.__db.collection('workflow_runs').findOne({ _id: legacyId })
  assert.ok(legacy, 'the legacy row disappeared')
  assert.ok(!('steps' in legacy), 'the new run added a steps field to the legacy row')
  assert.strictEqual(legacy.output, 'old answer', 'the legacy row was modified')
  assert.strictEqual(legacy.durationMs, 42, 'the legacy row was modified')
  // Readers treat a missing field as "no step data".
  assert.deepStrictEqual(toStoredSteps(legacy.steps), [], 'a missing steps field must read as no steps')

  const fresh = await latestRun()
  assert.ok(Array.isArray(fresh.steps) && fresh.steps.length === 3, 'the new run did not store its steps')
})
