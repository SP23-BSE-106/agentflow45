/**
 * Agent-controls trigger enforcement tests (Job 6 — Lane D: S3/S5 on the
 * trigger/webhook/form entries, S4 non-regression).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - Schedule sweep (triggersCheckPost): a paused agent's due schedule is
 *   skipped honestly (skipped list, reason 'Agent is paused') — no run
 *   started, no LLM call, no failed-run row, schedule.lastFiredAt not
 *   stamped. An active agent's due schedule fires exactly as today; an
 *   agent with no status field (old row) and a draft agent are skipped
 *   as 'Workflow is not active', exactly as today; a paused agent with
 *   a broken cron is still just skipped, never an error.
 * - Webhook entry (webhookPost): a paused agent is refused in both
 *   modes with the plain-words 'This agent is paused.' (403) — no run,
 *   no LLM call, and the last-received bookkeeping is not touched. The
 *   token checks still run FIRST: a wrong token answers 404 and never
 *   leaks the pause state. An active agent fires in both modes, with
 *   the receipt noted.
 * - Form entry (formsPost/formsGet): a paused agent's submission is
 *   refused with 'This agent is paused.' (403 JSON, HTML result page
 *   for a browser form post) — no run, no LLM call. A form VIEW (GET)
 *   for a paused agent still renders the definition. An active agent's
 *   submission runs, and an agent with no status field submits exactly
 *   as today.
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/agent-controls-triggers.cjs')
 * tsconfig wiring (tests/phase3/tsconfig.json include list):
 *   "../../src/lib/triggers/**\/*" — so the three route modules compile
 *   into out/ (src/lib/agents/paused.ts rides in as their import).
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const llmFake = require('../fakes/llm.cjs')
const { triggersCheckPost } = require('@/lib/triggers/checkRoute')
const { webhookPost } = require('@/lib/triggers/webhookRoute')
const { formsPost, formsGet } = require('@/lib/triggers/formsRoute')

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const LLM_ANSWER = 'TEST-LLM-ANSWER'
const PAUSED_MSG = 'This agent is paused.'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target) {
  return { id, source, target }
}

/** trigger → answer LLM → output: the smallest runnable graph. */
function agentGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

/**
 * Same runnable graph plus a formTrigger node carrying the form
 * definition. The formTrigger node is NOT on the execution path (the
 * string executor only knows legacy trigger entries — see forms.ts),
 * it only defines the hosted form.
 */
function formGraph() {
  const graph = agentGraph()
  graph.nodes.push(
    node('f', 'Contact Form', 'formTrigger', {
      formTitle: 'Contact',
      formFields: [{ name: 'input', label: 'Your message', type: 'text', required: true }],
    }),
  )
  return graph
}

async function seedAgent(name, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name,
    prompt: `You are ${name}.`,
    workflow: agentGraph(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
}

async function runRows(agentId) {
  return dbFake.__db
    .collection('workflow_runs')
    .find({ userId: USER, agentId: agentId.toHexString() })
    .toArray()
}

async function agentDoc(agentId) {
  return dbFake.__db.collection('agents').findOne({ _id: agentId })
}

// ── Schedule sweep ───────────────────────────────────────────────────

test('check: paused agent with due schedule is skipped, no run, no LLM call, lastFiredAt untouched', async () => {
  const agentId = await seedAgent('Paused Scheduler', {
    status: 'paused',
    schedule: { cron: '* * * * *' },
  })
  const res = await triggersCheckPost(req('http://localhost:3000/api/triggers/check'))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.checked, 1)
  assert.deepStrictEqual(body.fired, [], 'a paused agent must not fire')
  assert.strictEqual(body.skipped.length, 1)
  assert.strictEqual(body.skipped[0].agentId, agentId.toHexString())
  assert.strictEqual(body.skipped[0].reason, 'Agent is paused')
  assert.deepStrictEqual(body.errors, [], 'a skipped schedule is not an error')
  assert.strictEqual((await runRows(agentId)).length, 0, 'no run row may be written for a skipped schedule')
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call may happen for a skipped schedule')
  const stored = await agentDoc(agentId)
  assert.strictEqual(
    stored.schedule.lastFiredAt,
    undefined,
    'lastFiredAt must not be stamped for a skipped schedule',
  )
})

test('check: active agent with due schedule fires exactly as today', async () => {
  const agentId = await seedAgent('Active Scheduler', {
    status: 'active',
    schedule: { cron: '* * * * *' },
  })
  const res = await triggersCheckPost(req('http://localhost:3000/api/triggers/check'))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.fired.length, 1)
  assert.strictEqual(body.fired[0].agentId, agentId.toHexString())
  assert.strictEqual(body.fired[0].ok, true, JSON.stringify(body.fired[0]))
  assert.strictEqual(body.fired[0].output, LLM_ANSWER)
  assert.deepStrictEqual(body.skipped, [])
  assert.strictEqual((await runRows(agentId)).length, 1, 'the fired schedule writes one run row')
  // R1: the fired run's one node call plus its critic evaluation.
  assert.strictEqual(llmFake.__calls().length, 2)
  assert.strictEqual(llmFake.__calls().filter((c) => !llmFake.isCriticCall(c)).length, 1)
  const stored = await agentDoc(agentId)
  assert.ok(stored.schedule.lastFiredAt instanceof Date, 'lastFiredAt is stamped for a fired schedule')
})

test('check: agent with no status field is skipped as today, not treated as paused', async () => {
  const agentId = await seedAgent('Old Row Scheduler', {
    schedule: { cron: '* * * * *' },
  })
  const res = await triggersCheckPost(req('http://localhost:3000/api/triggers/check'))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.deepStrictEqual(body.fired, [])
  assert.strictEqual(body.skipped.length, 1)
  assert.strictEqual(body.skipped[0].reason, 'Workflow is not active')
  assert.strictEqual((await runRows(agentId)).length, 0)
  assert.strictEqual(llmFake.__calls().length, 0)
})

test('check: draft agent is skipped as not active, exactly as today', async () => {
  const agentId = await seedAgent('Draft Scheduler', {
    status: 'draft',
    schedule: { cron: '* * * * *' },
  })
  const res = await triggersCheckPost(req('http://localhost:3000/api/triggers/check'))
  const body = await readJson(res)
  assert.strictEqual(body.skipped.length, 1)
  assert.strictEqual(body.skipped[0].reason, 'Workflow is not active')
  assert.strictEqual((await runRows(agentId)).length, 0)
  assert.strictEqual(llmFake.__calls().length, 0)
})

test('check: paused agent with a broken cron is still just skipped, never an error', async () => {
  const agentId = await seedAgent('Paused Broken Cron', {
    status: 'paused',
    schedule: { cron: 'not a cron' },
  })
  const res = await triggersCheckPost(req('http://localhost:3000/api/triggers/check'))
  const body = await readJson(res)
  assert.strictEqual(body.skipped.length, 1)
  assert.strictEqual(body.skipped[0].reason, 'Agent is paused')
  assert.deepStrictEqual(body.errors, [], 'a paused agent with a broken cron must not error the sweep')
  assert.strictEqual((await runRows(agentId)).length, 0)
  assert.strictEqual(llmFake.__calls().length, 0)
})

// ── Webhook entry ────────────────────────────────────────────────────

test('webhook: active agent production fires and the receipt is noted', async () => {
  const agentId = await seedAgent('Active Webhook', { status: 'active' })
  const res = await webhookPost(
    req(`http://localhost:3000/api/webhooks/${agentId.toHexString()}/production`, {
      body: { hello: 'world' },
    }),
    agentId.toHexString(),
    'production',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  assert.strictEqual(body.output, LLM_ANSWER)
  // R1: the fired run's one node call plus its critic evaluation.
  assert.strictEqual(llmFake.__calls().length, 2)
  assert.strictEqual(llmFake.__calls().filter((c) => !llmFake.isCriticCall(c)).length, 1)
  assert.strictEqual((await runRows(agentId)).length, 1)
  const stored = await agentDoc(agentId)
  assert.ok(stored.webhookLastReceivedAt instanceof Date, 'receipt must be noted for a fired webhook')
  assert.strictEqual(typeof stored.webhookLastReceivedSummary, 'string')
})

test('webhook: paused agent production refused with plain words, no run, no receipt', async () => {
  const agentId = await seedAgent('Paused Webhook', { status: 'paused' })
  const res = await webhookPost(
    req(`http://localhost:3000/api/webhooks/${agentId.toHexString()}/production`, {
      body: { hello: 'world' },
    }),
    agentId.toHexString(),
    'production',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.strictEqual(body.error, PAUSED_MSG)
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused webhook must not call the LLM')
  assert.strictEqual((await runRows(agentId)).length, 0, 'a refused webhook must not run the workflow')
  const stored = await agentDoc(agentId)
  assert.strictEqual(
    stored.webhookLastReceivedAt,
    undefined,
    'a refused webhook must not be recorded as a successful receipt',
  )
  assert.strictEqual(stored.webhookLastReceivedSummary, undefined)
})

test('webhook: paused agent with secret + wrong token answers 404 and never leaks pause state', async () => {
  const agentId = await seedAgent('Paused Secret Webhook', {
    status: 'paused',
    webhookSecret: 's3cr3t-token',
  })
  const res = await webhookPost(
    req(`http://localhost:3000/api/webhooks/${agentId.toHexString()}/production?token=wrong-token`, {
      body: { hello: 'world' },
    }),
    agentId.toHexString(),
    'production',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 404, JSON.stringify(body))
  assert.ok(!JSON.stringify(body).toLowerCase().includes('paused'), `must not leak pause state: ${JSON.stringify(body)}`)
  assert.strictEqual(llmFake.__calls().length, 0)
  assert.strictEqual((await runRows(agentId)).length, 0)
})

test('webhook: paused agent test mode with valid token refused, no run', async () => {
  const agentId = await seedAgent('Paused Test Webhook', { status: 'paused' })
  await dbFake.__db.collection('webhook_registrations').insertOne({
    workflowId: agentId.toHexString(),
    userId: USER,
    mode: 'test',
    path: `/api/webhooks/${agentId.toHexString()}/test`,
    secret: 'test-secret',
    createdAt: new Date(),
  })
  const res = await webhookPost(
    req(`http://localhost:3000/api/webhooks/${agentId.toHexString()}/test?token=test-secret`, {
      body: { hello: 'world' },
    }),
    agentId.toHexString(),
    'test',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.strictEqual(body.error, PAUSED_MSG)
  assert.strictEqual(llmFake.__calls().length, 0)
  assert.strictEqual((await runRows(agentId)).length, 0)
  const stored = await agentDoc(agentId)
  assert.strictEqual(stored.webhookLastReceivedAt, undefined, 'a refused test webhook records no receipt')
})

test('webhook: active agent test mode with valid token fires', async () => {
  const agentId = await seedAgent('Active Test Webhook', { status: 'active' })
  await dbFake.__db.collection('webhook_registrations').insertOne({
    workflowId: agentId.toHexString(),
    userId: USER,
    mode: 'test',
    path: `/api/webhooks/${agentId.toHexString()}/test`,
    secret: 'test-secret',
    createdAt: new Date(),
  })
  const res = await webhookPost(
    req(`http://localhost:3000/api/webhooks/${agentId.toHexString()}/test?token=test-secret`, {
      body: { hello: 'world' },
    }),
    agentId.toHexString(),
    'test',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  assert.strictEqual(body.output, LLM_ANSWER)
  // R1: the fired run's one node call plus its critic evaluation.
  assert.strictEqual(llmFake.__calls().length, 2)
  assert.strictEqual(llmFake.__calls().filter((c) => !llmFake.isCriticCall(c)).length, 1)
})

test('webhook: test mode wrong token answers 404, no leak', async () => {
  const agentId = await seedAgent('Paused Test Webhook 2', { status: 'paused' })
  await dbFake.__db.collection('webhook_registrations').insertOne({
    workflowId: agentId.toHexString(),
    userId: USER,
    mode: 'test',
    path: `/api/webhooks/${agentId.toHexString()}/test`,
    secret: 'test-secret',
    createdAt: new Date(),
  })
  const res = await webhookPost(
    req(`http://localhost:3000/api/webhooks/${agentId.toHexString()}/test?token=wrong-token`, {
      body: { hello: 'world' },
    }),
    agentId.toHexString(),
    'test',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 404, JSON.stringify(body))
  assert.ok(!JSON.stringify(body).toLowerCase().includes('paused'), `must not leak pause state: ${JSON.stringify(body)}`)
  assert.strictEqual(llmFake.__calls().length, 0)
  assert.strictEqual((await runRows(agentId)).length, 0)
})

test('webhook: draft agent production still refused as not active, exactly as today', async () => {
  const agentId = await seedAgent('Draft Webhook', { status: 'draft' })
  const res = await webhookPost(
    req(`http://localhost:3000/api/webhooks/${agentId.toHexString()}/production`, {
      body: { hello: 'world' },
    }),
    agentId.toHexString(),
    'production',
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.ok(body.error.includes('not active'), `error: ${body.error}`)
  assert.strictEqual(llmFake.__calls().length, 0)
  assert.strictEqual((await runRows(agentId)).length, 0)
})

// ── Form entry ───────────────────────────────────────────────────────

test('forms: paused agent submission (JSON) refused with plain words, no run', async () => {
  const agentId = await seedAgent('Paused Form', { status: 'paused', workflow: formGraph() })
  const res = await formsPost(
    req(`http://localhost:3000/api/forms/${agentId.toHexString()}`, {
      body: { input: 'hello' },
    }),
    agentId.toHexString(),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.strictEqual(body.error, PAUSED_MSG)
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused submission must not call the LLM')
  assert.strictEqual((await runRows(agentId)).length, 0, 'a refused submission must not run the workflow')
})

test('forms: paused agent submission (browser form post) refused in HTML, no run', async () => {
  const agentId = await seedAgent('Paused HTML Form', { status: 'paused', workflow: formGraph() })
  const res = await formsPost(
    new Request(`http://localhost:3000/api/forms/${agentId.toHexString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'input=hello',
    }),
    agentId.toHexString(),
  )
  const text = await res.text()
  assert.ok(text.includes(PAUSED_MSG), `HTML result page must carry the pause message: ${text.slice(0, 300)}`)
  assert.strictEqual(llmFake.__calls().length, 0)
  assert.strictEqual((await runRows(agentId)).length, 0)
})

test('forms: active agent submission runs', async () => {
  const agentId = await seedAgent('Active Form', { status: 'active', workflow: formGraph() })
  const res = await formsPost(
    req(`http://localhost:3000/api/forms/${agentId.toHexString()}`, {
      body: { input: 'hello' },
    }),
    agentId.toHexString(),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  assert.strictEqual(body.output, LLM_ANSWER)
  // R1: the always-on critic evaluates the form answer — 1 node call + 1 verdict.
  const formCalls = llmFake.__calls()
  assert.strictEqual(formCalls.filter((c) => !llmFake.isCriticCall(c)).length, 1, 'the form run must call the model exactly once for the node')
  assert.strictEqual(formCalls.filter((c) => llmFake.isCriticCall(c)).length, 1, 'the form answer must be critic-evaluated once')
  assert.strictEqual((await runRows(agentId)).length, 1)
})

test('forms: paused agent form view (GET) still renders the definition', async () => {
  const agentId = await seedAgent('Paused Form View', { status: 'paused', workflow: formGraph() })
  const res = await formsGet(agentId.toHexString())
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.workflowId, agentId.toHexString())
  assert.ok(Array.isArray(body.fields) && body.fields.length > 0, `definition: ${JSON.stringify(body)}`)
  assert.strictEqual(body.fields[0].name, 'input')
  // The active agent's form renders the same way.
  const activeId = await seedAgent('Active Form View', { status: 'active', workflow: formGraph() })
  const activeRes = await formsGet(activeId.toHexString())
  assert.strictEqual(activeRes.status, 200)
})

test('forms: agent with no status field submits exactly as today', async () => {
  const agentId = await seedAgent('Old Row Form', { workflow: formGraph() })
  const res = await formsPost(
    req(`http://localhost:3000/api/forms/${agentId.toHexString()}`, {
      body: { input: 'hello' },
    }),
    agentId.toHexString(),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  assert.strictEqual(body.output, LLM_ANSWER)
  // R1: the always-on critic evaluates the form answer — 1 node call + 1 verdict.
  const oldRowCalls = llmFake.__calls()
  assert.strictEqual(oldRowCalls.filter((c) => !llmFake.isCriticCall(c)).length, 1, 'the form run must call the model exactly once for the node')
  assert.strictEqual(oldRowCalls.filter((c) => llmFake.isCriticCall(c)).length, 1, 'the form answer must be critic-evaluated once')
})
