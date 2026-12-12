/**
 * Pause holds waiting runs too (Job 8 — R1–R6).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - (a) Sweep holds a paused agent's due wait: the run is recorded in
 *   `skipped` (reason 'This agent is paused.'), NOT in `resumed` or
 *   `errors`; the waiting row survives, no run continues, no LLM call.
 * - (b) Manual resume (POST /api/executions/[id]/resume) while paused
 *   answers 403 with 'This agent is paused.' and the row survives.
 * - (c) Starting the agent again: the next sweep resumes the waiting
 *   run and it finishes (row gone, LLM answer returned).
 * - (d) A running (active) agent's waiting run resumes on time,
 *   exactly as today.
 * - (e) Fail-soft is untouched: a resume whose agent is gone, or whose
 *   workflowId is not a valid id, still resumes as today (no agent,
 *   no crash) — only the paused refusal stops a resume.
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/pause-waits.cjs')
 * tsconfig wiring (tests/phase3/tsconfig.json include list):
 *   "../../src/lib/execution/executionsRoute.ts" — so the manual-resume
 *   handler compiles into out/ (resume.ts + checkRoute.ts were already
 *   included; the triggers glob covers the sweep).
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { triggersCheckPost } = require('@/lib/triggers/checkRoute')
const { executionsResumePost } = require('@/lib/execution/executionsRoute')
const { saveWaitingExecution, getWaitingExecution } = require('@/lib/execution/waitStore')
const { itemFromText } = require('@/lib/nodes/items')

const USER = jwtFake.USER_A_ID
const LLM_ANSWER = 'TEST-LLM-ANSWER'
const PAUSED_MSG = 'This agent is paused.'

/** trigger → wait (1s, time) → llm → output. */
function waitLlmGraph() {
  return {
    nodes: [
      { id: 'n-trigger', name: 'Input', type: 'trigger', description: 'entry point' },
      { id: 'n-wait', name: 'Wait', type: 'wait', description: 'pause', config: { resumeKind: 'time', amount: 1, unit: 'seconds' } },
      { id: 'n-llm', name: 'LLM', type: 'llm', description: 'answer', config: { systemPrompt: 'Answer briefly.' } },
      { id: 'n-output', name: 'Output', type: 'output', description: 'return' },
    ],
    edges: [
      { id: 'e1', source: 'n-trigger', target: 'n-wait' },
      { id: 'e2', source: 'n-wait', target: 'n-llm' },
      { id: 'e3', source: 'n-llm', target: 'n-output' },
    ],
  }
}

async function seedAgent(name, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name,
    prompt: `You are ${name}.`,
    workflow: waitLlmGraph(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
}

/** A waiting row exactly as the Wait node saves it: paused at n-wait, due. */
async function seedWaiting(workflowId, graph) {
  const seedItem = itemFromText('Hello, resumed run.')
  const executionId = await saveWaitingExecution(
    {
      executionId: new ObjectId().toHexString(),
      workflowId,
      userId: USER,
      nodeId: 'n-wait',
      resumeAt: new Date(Date.now() - 1000),
      resumeKind: 'time',
      state: {
        graph,
        items: [seedItem],
        nodeResults: [
          { nodeId: 'n-trigger', name: 'Input', type: 'trigger', ok: true, durationMs: 1, items: [seedItem] },
          { nodeId: 'n-wait', name: 'Wait', type: 'wait', ok: true, durationMs: 1, items: [seedItem] },
        ],
        vars: {},
      },
    },
    dbFake.__db,
  )
  const waiting = await getWaitingExecution(executionId, dbFake.__db)
  assert.ok(waiting, 'the seeded waiting row was not found')
  return waiting
}

async function runRows(agentId) {
  return dbFake.__db
    .collection('workflow_runs')
    .find({ userId: USER, agentId: agentId.toHexString() })
    .toArray()
}

async function sweep() {
  const res = await triggersCheckPost(req('http://localhost:3000/api/triggers/check'))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  return body
}

// ── (a) Sweep holds a paused agent's due wait ────────────────────────

test('pause-waits (a): sweep holds a paused agent due wait — skipped, row survives, no run, no LLM call', async () => {
  const agentId = await seedAgent('Paused Waiter', { status: 'paused' })
  const graph = waitLlmGraph()
  const waiting = await seedWaiting(agentId.toHexString(), graph)

  const body = await sweep()

  assert.deepStrictEqual(body.resumed, [], 'a held run must not be recorded as resumed')
  assert.deepStrictEqual(body.errors, [], 'a held run is not an error')
  assert.strictEqual(body.skipped.length, 1, `sweep skipped: ${JSON.stringify(body.skipped)}`)
  assert.strictEqual(body.skipped[0].agentId, agentId.toHexString())
  assert.strictEqual(body.skipped[0].reason, PAUSED_MSG)
  assert.ok(
    await getWaitingExecution(waiting.executionId, dbFake.__db),
    'the waiting row must survive a held sweep — the run is not lost',
  )
  assert.strictEqual((await runRows(agentId)).length, 0, 'no run row may be written for a held wait')
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call may happen for a held wait')
})

// ── (b) Manual resume while paused → 403, row survives ──────────────

test('pause-waits (b): manual resume while paused answers 403, row survives', async () => {
  const agentId = await seedAgent('Paused Manual Waiter', { status: 'paused' })
  const graph = waitLlmGraph()
  const waiting = await seedWaiting(agentId.toHexString(), graph)

  jwtFake.__setToken('tok-user-a')
  const res = await executionsResumePost(
    req(`http://localhost:3000/api/executions/${waiting.executionId}/resume`, { body: {} }),
    waiting.executionId,
  )
  const body = await readJson(res)

  assert.strictEqual(res.status, 403, JSON.stringify(body))
  assert.strictEqual(body.error, PAUSED_MSG)
  assert.ok(
    await getWaitingExecution(waiting.executionId, dbFake.__db),
    'the waiting row must survive a refused manual resume',
  )
  assert.strictEqual((await runRows(agentId)).length, 0, 'no run row may be written for a refused resume')
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call may happen for a refused resume')
})

// ── (c) Start again → next sweep resumes and finishes ───────────────

test('pause-waits (c): starting the agent again lets the next sweep resume the waiting run to completion', async () => {
  const agentId = await seedAgent('Paused Then Started', { status: 'paused' })
  const graph = waitLlmGraph()
  const waiting = await seedWaiting(agentId.toHexString(), graph)

  const held = await sweep()
  assert.strictEqual(held.skipped.length, 1)
  assert.strictEqual(held.skipped[0].reason, PAUSED_MSG)
  assert.ok(await getWaitingExecution(waiting.executionId, dbFake.__db), 'the row must survive the hold')

  await dbFake.__db
    .collection('agents')
    .updateOne({ _id: agentId }, { $set: { status: 'active' } })

  const resumed = await sweep()
  assert.strictEqual(resumed.resumed.length, 1, `sweep resumed: ${JSON.stringify(resumed)}`)
  assert.strictEqual(resumed.resumed[0].executionId, waiting.executionId)
  assert.strictEqual(resumed.resumed[0].status, 'success')
  assert.ok(
    (resumed.resumed[0].output || '').includes(LLM_ANSWER),
    `the resumed run did not answer: ${JSON.stringify(resumed.resumed[0])}`,
  )
  assert.strictEqual(
    await getWaitingExecution(waiting.executionId, dbFake.__db),
    null,
    'the waiting row is deleted once the resumed run completes',
  )
  // R1: the always-on critic evaluates the resumed answer — 1 node call + 1 verdict.
  const resumedCallsC = llmFake.__calls()
  assert.strictEqual(resumedCallsC.filter((c) => !llmFake.isCriticCall(c)).length, 1, 'the resumed run calls the LLM exactly once')
  assert.strictEqual(resumedCallsC.filter((c) => llmFake.isCriticCall(c)).length, 1, 'the resumed answer must be critic-evaluated once')
})

// ── (d) Running agent resumes on time, unchanged ─────────────────────

test('pause-waits (d): an active agent waiting run resumes on time, exactly as today', async () => {
  const agentId = await seedAgent('Active Waiter', { status: 'active' })
  const graph = waitLlmGraph()
  const waiting = await seedWaiting(agentId.toHexString(), graph)

  const body = await sweep()

  assert.strictEqual(body.resumed.length, 1, `sweep resumed: ${JSON.stringify(body)}`)
  assert.strictEqual(body.resumed[0].executionId, waiting.executionId)
  assert.strictEqual(body.resumed[0].status, 'success')
  assert.ok((body.resumed[0].output || '').includes(LLM_ANSWER), 'the resumed run did not answer')
  assert.deepStrictEqual(body.skipped, [], 'a running agent resume is not skipped')
  assert.deepStrictEqual(body.errors, [])
  assert.strictEqual(
    await getWaitingExecution(waiting.executionId, dbFake.__db),
    null,
    'the waiting row is deleted by the resume',
  )
  // R1: the always-on critic evaluates the resumed answer — 1 node call + 1 verdict.
  const resumedCallsD = llmFake.__calls()
  assert.strictEqual(resumedCallsD.filter((c) => !llmFake.isCriticCall(c)).length, 1, 'the resumed run calls the LLM exactly once')
  assert.strictEqual(resumedCallsD.filter((c) => llmFake.isCriticCall(c)).length, 1, 'the resumed answer must be critic-evaluated once')
})

// ── (e) Fail-soft for agent-gone / bad-id resumes ────────────────────

test('pause-waits (e): a resume whose agent is gone still resumes as today, no crash', async () => {
  const goneId = new ObjectId().toHexString()
  const graph = waitLlmGraph()
  const waiting = await seedWaiting(goneId, graph)

  const body = await sweep()

  assert.strictEqual(body.resumed.length, 1, `sweep resumed: ${JSON.stringify(body)}`)
  assert.strictEqual(body.resumed[0].status, 'success')
  assert.ok((body.resumed[0].output || '').includes(LLM_ANSWER), 'the agent-gone resume did not answer')
  assert.deepStrictEqual(body.errors, [], 'an agent-gone resume is not an error')
  assert.strictEqual(
    await getWaitingExecution(waiting.executionId, dbFake.__db),
    null,
    'the waiting row is deleted by the fail-soft resume',
  )
})

test('pause-waits (e): a resume with a bad workflowId still resumes as today, no crash', async () => {
  const graph = waitLlmGraph()
  const waiting = await seedWaiting('not-an-agent-id', graph)

  const body = await sweep()

  assert.strictEqual(body.resumed.length, 1, `sweep resumed: ${JSON.stringify(body)}`)
  assert.strictEqual(body.resumed[0].status, 'success')
  assert.ok((body.resumed[0].output || '').includes(LLM_ANSWER), 'the bad-id resume did not answer')
  assert.deepStrictEqual(body.errors, [], 'a bad-id resume is not an error')
  assert.strictEqual(
    await getWaitingExecution(waiting.executionId, dbFake.__db),
    null,
    'the waiting row is deleted by the fail-soft resume',
  )
})
