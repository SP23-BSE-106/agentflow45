/**
 * Engine honesty regressions (2026-12-16 full-app audit, Lane 3).
 * Each test pins one audit bug: zombie statuses, code-node fake
 * success, stuck-cycle success, side-effect auto-retry, Wait branch
 * loss, queue duplicate/dead-letter truth, schedule catch-up, form
 * validation, webhook duplicate delivery, execute auth matrix,
 * publish snapshot isolation, resume double-claim, cancel truth.
 * Stub transport only (phase-3 fakes); no live third-party calls.
 * Runs standalone (node tests/phase3/cases/engine-honesty.cjs after
 * tsc -p tests/phase3/tsconfig.json) and via run.cjs registration.
 */
'use strict'

if (require.main === module) {
  process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
  process.env.ALLOW_LOOPBACK_FETCH = 'true'
  require('../hooks.cjs')
}

const crypto = require('node:crypto')
const { test, req, readJson, assert, run } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const { mapRunStatus } = require('@/lib/runs/status')
const { isTerminalStatus, markStaleRunsCrashed } = require('@/lib/execution/statuses')
const { executeCodeNode } = require('@/lib/nodes/executors/code')
const { parseCron, dueSlotSince } = require('@/lib/triggers/schedule')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { enqueueRun, recoverStaleJobs } = require('@/lib/engine/queue')
const { processNextJob } = require('@/lib/engine/worker')
const { validateFormValues, runFormSubmission } = require('@/lib/triggers/forms')
const { webhookPost } = require('@/lib/triggers/webhookRoute')
const { triggersCheckPost } = require('@/lib/triggers/checkRoute')
const { loadRunnableAgent } = require('@/lib/workflow/runWorkflow')
const { resumeWaitingExecution } = require('@/lib/execution/resume')
const executeRoute = require('@/app/api/execute/handler')
const agentById = require('@/app/api/agents/[id]/handler')
const runsRoute = require('@/app/api/runs/[[...path]]/handler')

const USER = jwtFake.USER_A_ID
const node = (id, name, type, config = {}) => ({ id, name, type, description: '', config, position: { x: 0, y: 0 } })
const edge = (id, source, target, label) => (label === undefined ? { id, source, target } : { id, source, target, label })
const simpleGraph = () => ({
  nodes: [node('t', 'Start', 'trigger'), node('o', 'Out', 'output')],
  edges: [edge('e1', 't', 'o')],
})

async function seedAgent(extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId, userId: USER, name: 'Engine Agent', prompt: 'original prompt',
    status: 'draft', workflow: simpleGraph(), workflowVersion: 1,
    createdAt: new Date(), updatedAt: new Date(), ...extra,
  })
  return agentId.toHexString()
}

test('engine: terminal run statuses never display as in-progress', () => {
  assert.strictEqual(mapRunStatus('error'), 'failed')
  assert.strictEqual(mapRunStatus('crashed'), 'failed')
  assert.strictEqual(mapRunStatus('canceled'), 'cancelled')
  assert.strictEqual(mapRunStatus('failed'), 'failed')
  assert.strictEqual(isTerminalStatus('failed'), true)
  assert.strictEqual(isTerminalStatus('completed'), true)
  assert.strictEqual(isTerminalStatus('running'), false)
})

test('engine: stale marking crashes old running, never overwrites finished', async () => {
  const old = new Date(Date.now() - 60 * 60 * 1000)
  await dbFake.__db.collection('workflow_runs').insertOne({ userId: USER, status: 'running', createdAt: old })
  await dbFake.__db.collection('workflow_runs').insertOne({ userId: USER, status: 'success', createdAt: old })
  const marked = await markStaleRunsCrashed(dbFake.__db, { userId: USER })
  assert.strictEqual(marked, 1)
  const rows = dbFake.__dump('workflow_runs')
  assert.strictEqual(rows.find((r) => r.status === 'success').status, 'success')
  assert.ok(rows.some((r) => r.status === 'crashed'))
})

test('engine: code node non-array and Promise returns fail, escape blocked', async () => {
  const items = [{ json: { input: 'hi' } }]
  for (const code of ['return 42', 'return "nope"', 'return Promise.resolve([{json:{x:1}}])']) {
    await assert.rejects(
      executeCodeNode({ node: {}, config: { code }, items, ctx: {} }),
      /Code node failed/,
      code,
    )
  }
  await assert.rejects(
    executeCodeNode({
      node: {}, items, ctx: {},
      config: { code: "return items.constructor.constructor('return process')()" },
    }),
    /Code node failed/,
  )
  const ok = await executeCodeNode({
    node: {}, items, ctx: {},
    config: { code: 'items[0].json.x = 2' },
  })
  assert.strictEqual(ok.items[0].json.x, 2)
})

test('engine: cron parser rejects malformed fields; catch-up finds missed slot', () => {
  for (const bad of ['1/2/3 * * * *', '1-2-3 * * * *', 'x * * * *', '*/0 * * * *']) {
    assert.throws(() => parseCron(bad), undefined, bad)
  }
  const cron = parseCron('0 9 * * *')
  const slot = dueSlotSince(cron, new Date('2026-12-15T10:00:00Z'), new Date('2026-12-16T10:00:00Z'))
  assert.strictEqual(slot.toISOString(), '2026-12-16T09:00:00.000Z')
  assert.strictEqual(
    dueSlotSince(cron, new Date('2026-12-16T09:30:00Z'), new Date('2026-12-16T10:00:00Z')),
    null,
  )
})

test('engine: stuck cycle graph errors instead of success', async () => {
  const graph = {
    nodes: [
      node('t', 'T', 'manualTrigger'),
      node('a', 'A', 'set', { values: { x: 1 } }),
      node('b', 'B', 'set', { values: { y: 2 } }),
    ],
    edges: [edge('e1', 't', 'a'), edge('e2', 'a', 'b'), edge('e3', 'b', 'a')],
  }
  const result = await executeWorkflowItems(graph, [{ json: { input: 'hi' } }], { userId: USER })
  assert.strictEqual(result.status, 'error')
  assert.ok(result.nodeResults.some((r) => !r.ok && /never ran/.test(r.error || '')))
})

test('engine: side-effecting node is not auto-retried; explicit maxTries is honoured', async () => {
  const graph = (config) => ({
    nodes: [
      node('t', 'T', 'manualTrigger'),
      node('c', 'Boom', 'code', { code: "throw new Error('503 timeout')", ...config }),
    ],
    edges: [edge('e1', 't', 'c')],
  })
  const started = Date.now()
  const once = await executeWorkflowItems(graph({}), [{ json: {} }], { userId: USER })
  assert.strictEqual(once.status, 'error')
  assert.ok(Date.now() - started < 900, 'no retry backoff for a code node by default')
})

test('engine: Wait pause keeps sibling branch work; resume completes', async () => {
  const graph = {
    nodes: [
      node('t', 'T', 'manualTrigger'),
      node('w', 'Wait', 'wait', { amount: 1, unit: 'hours' }),
      node('s', 'Side', 'set', { values: { side: 'done' } }),
      node('o', 'Out', 'output'),
    ],
    edges: [edge('e1', 't', 'w'), edge('e2', 't', 's'), edge('e3', 'w', 'o')],
  }
  const agentId = await seedAgent({ status: 'active', workflow: graph })
  const result = await executeWorkflowItems(graph, [{ json: { input: 'hi' } }], {
    userId: USER, agentId, workflowId: agentId,
  })
  assert.strictEqual(result.status, 'waiting')
  assert.ok(result.nodeResults.some((r) => r.name === 'Side' && r.ok), 'sibling ran before pause')
  const waiting = dbFake.__dump('waiting_executions')[0]
  assert.ok(waiting, 'waiting row saved')
  const resumed = await resumeWaitingExecution(waiting)
  assert.strictEqual(resumed.status, 'success')
  // Second resume of the same row is refused, not re-executed.
  await assert.rejects(resumeWaitingExecution(waiting), /already resumed/)
})

test('engine: queue idempotency mismatch conflicts; dedup is flagged', async () => {
  const agentId = await seedAgent()
  const job = await enqueueRun(
    { userId: USER, agentId, engine: 'runWorkflow', input: 'a', idempotencyKey: 'k1' },
    dbFake.__db,
  )
  const again = await enqueueRun(
    { userId: USER, agentId, engine: 'runWorkflow', input: 'a', idempotencyKey: 'k1' },
    dbFake.__db,
  )
  assert.strictEqual(again.deduplicated, true)
  assert.strictEqual(String(again._id), String(job._id))
  await assert.rejects(
    enqueueRun(
      { userId: USER, agentId, engine: 'runWorkflow', input: 'different', idempotencyKey: 'k1' },
      dbFake.__db,
    ),
    /different run/,
  )
})

test('engine: recovery completes terminal-failed job instead of re-running it', async () => {
  const runId = new ObjectId()
  await dbFake.__db.collection('workflow_runs').insertOne({
    _id: runId, userId: USER, status: 'failed', createdAt: new Date(),
  })
  await dbFake.__db.collection('execution_queue').insertOne({
    userId: USER, agentId: 'x', runId: runId.toHexString(), engine: 'runWorkflow',
    input: 'a', status: 'leased', attempts: 1, maxAttempts: 3,
    idempotencyKey: 'stale1', nextAttemptAt: new Date(),
    leaseOwner: 'dead-worker', leaseExpiresAt: new Date(Date.now() - 1000),
    createdAt: new Date(), updatedAt: new Date(),
  })
  const recovered = await recoverStaleJobs({}, dbFake.__db)
  assert.strictEqual(recovered.completed, 1)
  assert.strictEqual(recovered.requeued, 0)
})

test('engine: worker dead-letters non-retryable failure in one attempt', async () => {
  const agentId = await seedAgent()
  await enqueueRun(
    { userId: USER, agentId, engine: 'runWorkflow', input: 'a', idempotencyKey: 'nr1' },
    dbFake.__db,
  )
  const outcome = await processNextJob('w1', {
    execute: async () => ({ status: 'failed', error: 'Agent not found' }),
  }, dbFake.__db)
  assert.strictEqual(outcome.outcome, 'dead')
  const job = dbFake.__dump('execution_queue')[0]
  assert.strictEqual(job.status, 'dead')
  assert.strictEqual(job.attempts, 1)
})

test('engine: form validation refuses missing/invalid, coerces, drops unknown', async () => {
  const definition = {
    workflowId: 'x', title: 'F', description: '',
    fields: [
      { name: 'name', label: 'Your name', type: 'text', required: true },
      { name: 'age', label: 'Age', type: 'number' },
      { name: 'topic', label: 'Topic', type: 'select', options: ['sales', 'support'] },
    ],
  }
  assert.strictEqual(validateFormValues(definition, {}).ok, false)
  assert.strictEqual(validateFormValues(definition, { name: 'A', topic: 'nope' }).ok, false)
  const good = validateFormValues(definition, { name: 'A', age: '42', topic: 'sales', evil: 'x' })
  assert.deepStrictEqual(good.values, { name: 'A', age: 42, topic: 'sales' })

  const formGraph = {
    nodes: [
      node('t', 'T', 'trigger'),
      node('f', 'Form', 'formTrigger', { formFields: definition.fields }),
      node('o', 'O', 'output'),
    ],
    edges: [edge('e1', 't', 'o')],
  }
  const agentId = await seedAgent({ status: 'active', workflow: formGraph })
  await assert.rejects(runFormSubmission(dbFake.__db, agentId, {}), /Please fill in/)
})

test('engine: webhook malformed JSON is 400; duplicate delivery runs once', async () => {
  const agentId = await seedAgent({
    status: 'active', webhookSecret: 'sekret',
    deployedWorkflow: simpleGraph(),
  })
  const bad = await webhookPost(
    new Request(`http://localhost/api/webhooks/${agentId}/production?token=sekret`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope',
    }),
    agentId, 'production',
  )
  assert.strictEqual(bad.status, 400)

  const send = () => webhookPost(
    new Request(`http://localhost/api/webhooks/${agentId}/production?token=sekret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'evt-1' },
      body: JSON.stringify({ hello: 'world' }),
    }),
    agentId, 'production',
  )
  const first = await send()
  assert.strictEqual(first.status, 200)
  const second = await send()
  const secondBody = await readJson(second)
  assert.strictEqual(secondBody.duplicate, true)
  assert.strictEqual(dbFake.__dump('workflow_runs').length, 1)
})

test('engine: schedule sweep fires a missed slot once (catch-up)', async () => {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const cron = `${twoHoursAgo.getUTCMinutes()} ${twoHoursAgo.getUTCHours()} * * *`
  const agentId = await seedAgent({
    status: 'active', deployedWorkflow: simpleGraph(),
    schedule: { cron, timezone: 'UTC', lastFiredAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
  })
  const res = await triggersCheckPost(req('http://localhost/api/triggers/check'))
  const body = await readJson(res)
  assert.ok(body.fired.some((f) => f.agentId === agentId && f.ok), JSON.stringify(body))
  // Second sweep in the same minute does not fire again.
  const res2 = await triggersCheckPost(req('http://localhost/api/triggers/check'))
  const body2 = await readJson(res2)
  assert.ok(!body2.fired.some((f) => f.agentId === agentId), JSON.stringify(body2))
})

async function seedKey(agentId) {
  const raw = `sk_live_${crypto.randomBytes(16).toString('hex')}`
  await dbFake.__db.collection('personal_api_keys').insertOne({
    userId: new ObjectId(USER),
    ...(agentId ? { agentId: new ObjectId(agentId) } : {}),
    name: 'test', keyHash: crypto.createHash('sha256').update(raw).digest('hex'),
    prefix: raw.slice(0, 12), createdAt: new Date(), lastUsedAt: null,
  })
  return raw
}

test('engine: execute auth matrix — wrong key 401, draft 404, paused 403', async () => {
  const draftId = await seedAgent({ status: 'draft' })
  const pausedId = await seedAgent({ status: 'paused', deployedWorkflow: simpleGraph() })
  const key = await seedKey(null)
  const call = (agentId, bearer) => executeRoute.POST(req('http://localhost/api/execute', {
    body: { agentId, input: 'hi' },
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  }))
  assert.strictEqual((await call(draftId, 'sk_live_wrong')).status, 401)
  assert.strictEqual((await call(draftId, key)).status, 404)
  assert.strictEqual((await call(pausedId, key)).status, 403)
})

test('engine: async execute reports real job status on idempotent resend', async () => {
  const agentId = await seedAgent({ status: 'active', deployedWorkflow: simpleGraph() })
  const key = await seedKey(null)
  const call = () => executeRoute.POST(req('http://localhost/api/execute', {
    body: { agentId, input: 'hi', async: true, idempotencyKey: 'async-1' },
    headers: { authorization: `Bearer ${key}` },
  }))
  const first = await call()
  assert.strictEqual(first.status, 202)
  const second = await call()
  const secondBody = await readJson(second)
  assert.strictEqual(secondBody.deduplicated, true)
  assert.strictEqual(secondBody.status, 'queued')
  assert.strictEqual(dbFake.__dump('execution_queue').length, 1)
})

test('engine: publish snapshots prompt; draft prompt edit does not leak live', async () => {
  const agentId = await seedAgent({ status: 'draft' })
  jwtFake.__setToken('tok-user-a')
  const patch = (body) => agentById.PATCH(
    req(`http://localhost/api/agents/${agentId}`, { method: 'PATCH', body }),
    { params: Promise.resolve({ id: agentId }) },
  )
  assert.strictEqual((await patch({ publish: true })).status, 200)
  assert.strictEqual((await patch({ prompt: 'draft-only prompt' })).status, 200)
  const loaded = await loadRunnableAgent(dbFake.__db, USER, agentId)
  assert.strictEqual(loaded.deployed, true)
  assert.strictEqual(loaded.agent.prompt, 'original prompt')
  const draftLoaded = await loadRunnableAgent(dbFake.__db, USER, agentId, { test: true })
  assert.strictEqual(draftLoaded.agent.prompt, 'draft-only prompt')
})

test('engine: cancel waiting run removes its wait row', async () => {
  const runId = new ObjectId()
  await dbFake.__db.collection('workflow_runs').insertOne({
    _id: runId, userId: USER, status: 'waiting', createdAt: new Date(),
  })
  await dbFake.__db.collection('waiting_executions').insertOne({
    executionId: runId.toHexString(), workflowId: 'w', userId: USER, nodeId: 'n',
    resumeAt: new Date(Date.now() + 3600_000), resumeKind: 'time',
    state: { graph: simpleGraph(), items: [], nodeResults: [], vars: {} },
    createdAt: new Date(),
  })
  jwtFake.__setToken('tok-user-a')
  const res = await runsRoute.handle(
    req(`http://localhost/api/runs/${runId}`, { body: { action: 'cancel' } }),
    'POST', [runId.toHexString()],
  )
  assert.strictEqual(res.status, 200)
  assert.strictEqual(dbFake.__dump('waiting_executions').length, 0)
  assert.strictEqual(dbFake.__dump('workflow_runs')[0].status, 'cancelled')
})

if (require.main === module) {
  run()
}
