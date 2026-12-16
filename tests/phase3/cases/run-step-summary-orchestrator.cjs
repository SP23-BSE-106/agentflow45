/**
 * Run step summary tests (Lane C, run-step-summary contract S1 + S4).
 *
 * The orchestrator's own workflow_runs row: sequential / parallel /
 * supervisor / team runs store one step per executed unit, and the
 * queued-run row created by POST /api/runs carries steps: [] until its
 * resume finish path (resumeRun -> orchestrate) overwrites it. Handler
 * -direct, through the phase-3 require hook (fake DB, fake JWT, fake
 * LLM). Key material below is all placeholder test fixtures — no real
 * key ever appears here.
 *
 * What is covered:
 * - (a) Sequential orchestrate() stores one step per executed node, in
 *   order, with name/type/status/durationMs and a bounded summary.
 * - (b) A failing Condition node records its failed step honestly
 *   (status 'failed', run 'failed', no fake success).
 * - (c) Branching: the taken branch runs, the pruned branch's node is
 *   recorded 'skipped', and the downstream node still runs.
 * - (d) Parallel orchestrate() stores one step per node, in graph order.
 * - (e) Supervisor orchestrate() stores the plan step plus one step per
 *   plan task, from the task rows.
 * - (f) Team orchestrate() stores one step per agent turn, in transcript
 *   order.
 * - (g) POST /api/runs creates a 'queued' row with steps: []; resuming
 *   it through POST /api/runs/:id finishes it with the executed steps.
 * - (h) S4: a key-shaped token in an LLM answer is redacted from the
 *   stored step summary.
 * - (i) A failed LLM node retried through reexecuteFailedTask flips its
 *   stored step back to ok with the retry's output.
 *
 * What is NOT covered here, honestly: approval-pause/fail step writes
 * no longer exist (human approvals removed, eval-fix R3 — approvals.cjs
 * proves a legacy-flagged run completes with no pause); the
 * resolve/topologicalSort failure writes (steps: [] — no fake makes
 * those throw), and live provider answers (merge-time live proof P1–P4
 * runs those against a throwaway server).
 *
 * NOTE (scope): this file is not yet required by tests/phase3/run.cjs —
 * that file belongs to the merge lane. Run this file standalone:
 *   TMPDIR=<disk-backed> npx tsc -p tests/phase3/tsconfig.json
 *   node -e "require('./tests/phase3/hooks.cjs'); require('./tests/phase3/cases/run-step-summary-orchestrator.cjs'); require('./tests/phase3/harness.cjs').run()"
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { orchestrate, reexecuteFailedTask } = require('@/lib/orchestration/orchestrator')
const { handle } = require('@/app/api/runs/[[...path]]/handler')
const { MAX_STEP_SUMMARY_CHARS } = require('@/lib/mongo/workflowRun')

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

/** trigger → condition → Yes / No → output (labelled branch edges). */
function branchGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('c', 'Check', 'condition', { field: 'state', operator: 'contains', value: 'Hello' }),
      node('y', 'Yes', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('n', 'No', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [
      edge('e1', 't', 'c'),
      edge('e2', 'c', 'y', 'true'),
      edge('e3', 'c', 'n', 'false'),
      edge('e4', 'y', 'o'),
      edge('e5', 'n', 'o'),
    ],
  }
}

async function seedAgent(workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'RSS orchestrator agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
}

async function latestRun() {
  const rows = await dbFake.__db.collection('workflow_runs').find({}).sort({ createdAt: -1 }).toArray()
  return rows[0]
}

function assertStepShape(steps) {
  assert.ok(Array.isArray(steps), 'the run row carries no steps array')
  for (const step of steps) {
    assert.strictEqual(typeof step.nodeId, 'string', `step has no nodeId: ${JSON.stringify(step)}`)
    assert.strictEqual(typeof step.name, 'string', `step has no name: ${JSON.stringify(step)}`)
    assert.strictEqual(typeof step.type, 'string', `step has no type: ${JSON.stringify(step)}`)
    assert.ok(['ok', 'failed', 'skipped'].includes(step.status), `bad step status: ${JSON.stringify(step)}`)
    assert.strictEqual(typeof step.summary, 'string', `step has no summary string: ${JSON.stringify(step)}`)
    assert.ok(step.summary.length <= MAX_STEP_SUMMARY_CHARS, `step ${step.name} summary exceeds ${MAX_STEP_SUMMARY_CHARS} chars`)
    assert.strictEqual(typeof step.durationMs, 'number', `step ${step.name} has no numeric durationMs`)
    assert.ok(step.durationMs >= 0, `step ${step.name} has a negative durationMs`)
    assert.ok(!('items' in step), `step ${step.name} stored raw node items`)
  }
}

test('rss-c S1: sequential orchestrate stores one step per executed node, in order', async () => {
  const agentId = await seedAgent(simpleGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: jwtFake.USER_A_ID,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `run did not complete: ${JSON.stringify(result)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.status, 'completed', `row status is not completed: ${row.status}`)
  assertStepShape(row.steps)
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Start', 'AI step', 'Answer'],
    `wrong step names/order: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  assert.ok(row.steps.every((s) => s.status === 'ok'), 'not every sequential step is ok')
  assert.deepStrictEqual(
    row.steps.map((s) => s.type),
    ['trigger', 'llm', 'output'],
    `wrong step types: ${JSON.stringify(row.steps.map((s) => s.type))}`,
  )
  const llmStep = row.steps.find((s) => s.name === 'AI step')
  assert.ok(llmStep.summary.includes('TEST-LLM-ANSWER'), `LLM step summary does not carry the answer: ${llmStep.summary}`)
})

test('rss-c S1: a failing Condition node records its failed step honestly', async () => {
  const graph = simpleGraph()
  graph.nodes.splice(1, 0, node('bad', 'Bad check', 'condition', { field: 'bogus', operator: '==', value: 'x' }))
  graph.edges = [edge('e0', 't', 'bad'), edge('e1', 'bad', 'l'), edge('e2', 'l', 'o')]
  const agentId = await seedAgent(graph)
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: jwtFake.USER_A_ID,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'failed', 'a condition-failure run must not report completed')

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assert.strictEqual(row.status, 'failed', `row status is not failed: ${row.status}`)
  assertStepShape(row.steps)
  assert.strictEqual(row.steps.length, 2, `expected the trigger + failed condition steps, got ${JSON.stringify(row.steps)}`)
  const failed = row.steps.find((s) => s.status === 'failed')
  assert.ok(failed, `no failed step was stored: ${JSON.stringify(row.steps)}`)
  assert.strictEqual(failed.name, 'Bad check', `the wrong step is marked failed: ${failed.name}`)
  assert.strictEqual(failed.type, 'condition', `the failed step has the wrong type: ${failed.type}`)
  assert.ok((failed.error || '').length > 0, 'the failed step carries no reason')
  assert.ok(!row.steps.some((s) => s.name === 'AI step' && s.status === 'ok'), 'a step after the failure must not be recorded ok')
})

test('rss-c S1: branching records the pruned node as skipped, taken branch as ok', async () => {
  const agentId = await seedAgent(branchGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: jwtFake.USER_A_ID,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `branched run did not complete: ${JSON.stringify(result)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assertStepShape(row.steps)
  const byName = Object.fromEntries(row.steps.map((s) => [s.name, s]))
  assert.strictEqual(byName['Check'].status, 'ok', 'the condition step is not ok')
  assert.ok(byName['Check'].summary.includes('true'), `condition summary does not name the branch: ${byName['Check'].summary}`)
  assert.strictEqual(byName['Yes'].status, 'ok', 'the taken branch did not run ok')
  assert.strictEqual(byName['No'].status, 'skipped', `the pruned branch is not skipped: ${JSON.stringify(byName['No'])}`)
  assert.strictEqual(byName['Answer'].status, 'ok', 'the downstream node did not run')
  // Executed steps are in execution order; the skipped step is appended
  // at finalise (the pruned set is only known once the run ends).
  assert.deepStrictEqual(
    row.steps.filter((s) => s.status !== 'skipped').map((s) => s.name),
    ['Start', 'Check', 'Yes', 'Answer'],
    `executed steps are out of order: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
})

test('rss-c S1: parallel orchestrate stores one step per node, in graph order', async () => {
  const agentId = await seedAgent(simpleGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: jwtFake.USER_A_ID,
    mode: 'parallel',
  })
  assert.strictEqual(result.status, 'completed', `parallel run did not complete: ${JSON.stringify(result)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assertStepShape(row.steps)
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Start', 'AI step', 'Answer'],
    `wrong parallel step names/order: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  assert.ok(row.steps.every((s) => s.status === 'ok'), 'not every parallel step is ok')
})

test('rss-c S1: supervisor orchestrate stores the plan step plus one step per plan task', async () => {
  const agentId = await seedAgent(simpleGraph(), { role: 'researcher', capabilities: ['research'] })
  const plan = {
    objective: 'Research the topic and write notes',
    tasks: [
      {
        temporaryId: 't1',
        agentId: agentId.toHexString(),
        description: 'Research the topic',
        dependsOn: [],
        expectedOutput: 'Research notes',
      },
      {
        temporaryId: 't2',
        agentId: agentId.toHexString(),
        description: 'Write up the notes',
        dependsOn: ['t1'],
        expectedOutput: 'Written notes',
      },
    ],
    completionCriteria: ['notes written'],
  }
  llmFake.__setText(JSON.stringify(plan))
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Research the topic.',
    userId: jwtFake.USER_A_ID,
    mode: 'supervisor',
  })
  assert.strictEqual(result.status, 'completed', `supervisor run did not complete: ${JSON.stringify(result)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assertStepShape(row.steps)
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Supervisor plan', 'Research the topic', 'Write up the notes'],
    `wrong supervisor step names/order: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  assert.strictEqual(row.steps[0].type, 'supervisor', `plan step has the wrong type: ${row.steps[0].type}`)
  assert.ok(row.steps[0].summary.includes('Research the topic'), `plan step does not carry the objective: ${row.steps[0].summary}`)
  assert.ok(row.steps.slice(1).every((s) => s.type === 'supervisor_task'), 'plan task steps have the wrong type')
  assert.ok(row.steps.slice(1).every((s) => s.status === 'ok'), 'not every plan task step is ok')
})

test('rss-c S1: team orchestrate stores one step per agent turn', async () => {
  const ownerId = await seedAgent(simpleGraph(), { role: 'general' })
  const mateId = await seedAgent(simpleGraph(), { role: 'writer' })
  // The team is built from the graph's node agents: give the second node
  // its own agent so the run has two teammates.
  const graph = simpleGraph()
  graph.nodes[1].config = { ...graph.nodes[1].config, agentId: mateId.toHexString() }
  await dbFake.__db.collection('agents').updateOne(
    { _id: ownerId },
    { $set: { workflow: graph } },
  )
  llmFake.__setText('TEST-TEAM-ANSWER')
  const result = await orchestrate({
    agentId: ownerId.toHexString(),
    input: 'Hello team.',
    userId: jwtFake.USER_A_ID,
    mode: 'team',
  })
  assert.strictEqual(result.status, 'completed', `team run did not complete: ${JSON.stringify(result)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assertStepShape(row.steps)
  assert.ok(row.steps.length >= 1, `expected at least one team turn step, got ${JSON.stringify(row.steps)}`)
  assert.ok(row.steps.every((s) => s.type === 'team'), 'team steps have the wrong type')
  assert.ok(row.steps.every((s) => s.status === 'ok'), 'not every team turn step is ok')
  assert.ok(
    row.steps.some((s) => s.summary.includes('TEST-TEAM-ANSWER')),
    `no team step carries the turn text: ${JSON.stringify(row.steps.map((s) => s.summary))}`,
  )
})

test('rss-c S1: a queued run carries steps [] until its resume finishes it with steps', async () => {
  const agentId = await seedAgent(simpleGraph())
  jwtFake.__setToken('tok-user-a')
  llmFake.__setText('TEST-LLM-ANSWER')

  const created = await handle(
    req('http://localhost:3000/api/runs', { body: { agentId: agentId.toHexString(), mode: 'sequential' } }),
    'POST',
    [],
  )
  const createdBody = await readJson(created)
  assert.strictEqual(created.status, 201, `POST /api/runs did not create: ${JSON.stringify(createdBody)}`)
  const runId = createdBody.id || null
  assert.ok(runId, 'the create response carried no run id')

  const queued = await dbFake.__db.collection('workflow_runs').findOne({ _id: new ObjectId(runId) })
  assert.ok(queued, 'the queued row was not stored')
  assert.strictEqual(queued.status, 'queued', `queued row status is not queued: ${queued.status}`)
  assert.ok(Array.isArray(queued.steps) && queued.steps.length === 0, `a queued run must carry steps [], got ${JSON.stringify(queued.steps)}`)

  const resumed = await handle(
    req(`http://localhost:3000/api/runs/${runId}`, { body: { action: 'resume' } }),
    'POST',
    [runId],
  )
  const resumedBody = await readJson(resumed)
  assert.strictEqual(resumed.status, 200, `resume did not finish the run: ${JSON.stringify(resumedBody)}`)
  assert.strictEqual(resumedBody.status, 'completed', `resumed run did not complete: ${JSON.stringify(resumedBody)}`)

  const row = await dbFake.__db.collection('workflow_runs').findOne({ _id: new ObjectId(runId) })
  assert.ok(row, 'the resumed row vanished')
  assertStepShape(row.steps)
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Start', 'AI step', 'Answer'],
    `wrong resumed step names/order: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  assert.ok(row.steps.every((s) => s.status === 'ok'), 'not every resumed step is ok')
})

test('rss-c S4: a key-shaped token in an LLM answer is redacted from the stored step', async () => {
  const agentId = await seedAgent(simpleGraph())
  const token = 'sk-test-rss-c-token-abcdefghij1234'
  llmFake.__setText(`The answer mentions ${token} in passing.`)
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: jwtFake.USER_A_ID,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `run did not complete: ${JSON.stringify(result)}`)

  const row = await latestRun()
  assert.ok(row, 'no workflow_runs row was recorded')
  assertStepShape(row.steps)
  const json = JSON.stringify(row.steps)
  assert.ok(!json.includes(token), 'the key-shaped token leaked into stored steps')
  const llmStep = row.steps.find((s) => s.name === 'AI step')
  assert.ok(llmStep.summary.includes('[redacted]'), `the token was not redacted: ${llmStep.summary}`)
})

test('rss-c S1: a retried failed node flips its stored step back to ok', async () => {
  const agentId = await seedAgent(simpleGraph())
  llmFake.__setOk(false)
  const failed = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: jwtFake.USER_A_ID,
    mode: 'sequential',
  })
  assert.strictEqual(failed.status, 'failed', 'the LLM-failure run must not report completed')
  const failedRow = await latestRun()
  assertStepShape(failedRow.steps)
  const failedStep = failedRow.steps.find((s) => s.name === 'AI step')
  assert.ok(failedStep && failedStep.status === 'failed', `the LLM step is not failed: ${JSON.stringify(failedRow.steps)}`)

  const tasks = await dbFake.__db.collection('agent_tasks').find({
    userId: jwtFake.USER_A_ID,
    workflowRunId: String(failed.runId),
    status: 'failed',
  }).toArray()
  assert.strictEqual(tasks.length, 1, `expected one failed task row, got ${tasks.length}`)
  llmFake.__setOk(true)
  llmFake.__setText('TEST-RETRY-ANSWER')
  const retry = await reexecuteFailedTask({
    userId: jwtFake.USER_A_ID,
    runId: String(failed.runId),
    taskId: String(tasks[0]._id),
  })
  assert.strictEqual(retry.ok, true, `the retry did not succeed: ${JSON.stringify(retry)}`)

  const row = await dbFake.__db.collection('workflow_runs').findOne({ _id: new ObjectId(String(failed.runId)) })
  assert.ok(row, 'the retried row vanished')
  assertStepShape(row.steps)
  const retried = row.steps.find((s) => s.name === 'AI step')
  assert.ok(retried && retried.status === 'ok', `the retried step did not flip to ok: ${JSON.stringify(row.steps)}`)
  assert.ok(retried.summary.includes('TEST-RETRY-ANSWER'), `the retried step does not carry the retry output: ${retried.summary}`)
  assert.ok(!('error' in retried), 'the retried ok step still carries an error')
})
