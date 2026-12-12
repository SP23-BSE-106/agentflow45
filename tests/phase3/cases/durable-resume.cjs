/**
 * Durable resume tests (AF-013 / AF-014).
 *
 * Handler-direct, through the phase-3 require hook (fake DB, fake JWT,
 * fake LLM). No real keys, no network, no live MongoDB.
 *
 * What is covered:
 * - (a) Sequential crash-resume: a worker that dies after the run
 *   executed but before acknowledging the job leaves the run 'failed'
 *   at a bad Condition node; a new worker resumes it from the
 *   checkpoint — the completed LLM step is NOT called again (1 LLM
 *   call total across both attempts), its task row is NOT duplicated,
 *   and the run completes after the operator fixes the condition.
 *   The run's checkpoints record before+after per step, with the
 *   reused step marked reused; GET /api/runs/:id then shows the same
 *   'completed' status and queue 'done' the worker wrote (one source
 *   of truth — req 6).
 * - (b) Parallel crash-resume (the AF-003 deferral): the same shape in
 *   parallel mode — exactly ONE task row per node title across both
 *   attempts (no duplicates from the up-front creation), the completed
 *   LLM step is not re-called, and the run completes.
 * - (c) A paused run resumes after a "restart": a run row left
 *   'paused' with a completed first task is resumed by a fresh
 *   resumeRun call — the completed task is skipped, the rest runs.
 * - (d) A waiting (Wait-node) run survives a restart: its state lives
 *   in Mongo (waiting_executions), and a fresh resume call finishes
 *   it with no in-memory state.
 * - (e) A queued job survives a worker death: claim, expire the
 *   lease, recover, and a new worker processes it.
 * - (f) POST /api/execute with async:true enqueues (202) instead of
 *   executing inline; the worker then runs it and the run row says
 *   'success'. async + a pasted caller key is a 400 (keys are never
 *   persisted in a job row). Without async the route still executes
 *   inline (200) — the sandbox path is unchanged.
 *
 * What is NOT covered here, honestly: a real process kill mid-run
 * (the "crash" is simulated at the exact boundary the queue can
 * observe — the executor runs, then throws before the job is
 * acknowledged — plus the lease-expiry path, which is the
 * process-death path); live provider answers; phone click-throughs.
 */
'use strict'

const crypto = require('node:crypto')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { resumeRun } = require('@/lib/orchestration/orchestrator')
const { handle } = require('@/app/api/runs/[[...path]]/handler')
const executeRoute = require('@/app/api/execute/handler')
const { resumeWaitingExecution } = require('@/lib/execution/resume')
const { saveWaitingExecution, getWaitingExecution } = require('@/lib/execution/waitStore')
const { itemFromText, itemsToText } = require('@/lib/nodes/items')
const {
  enqueueRun,
  claimNextJob,
  recoverStaleJobs,
  getJob,
} = require('@/lib/engine/queue')
const { processNextJob, defaultJobExecutor } = require('@/lib/engine/worker')
const { getCheckpoints } = require('@/lib/execution/checkpoints')

const USER = jwtFake.USER_A_ID
const DB = () => dbFake.__db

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

/**
 * trigger → llm → condition(bogus) → output. Attempt 1 fails at the
 * condition (unknown field); the operator then fixes the config in the
 * stored run and the resume completes.
 */
function crashGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('a', 'AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('c', 'Check', 'condition', { field: 'bogus', operator: '==', value: 'x' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'a'), edge('e2', 'a', 'c'), edge('e3', 'c', 'o')],
  }
}

/** trigger → wait (1s, time) → llm → output. */
function waitGraph() {
  return {
    nodes: [
      node('n-trigger', 'Input', 'trigger', {}),
      node('n-wait', 'Wait', 'wait', { resumeKind: 'time', amount: 1, unit: 'seconds' }),
      node('n-llm', 'LLM', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('n-output', 'Output', 'output', {}),
    ],
    edges: [
      edge('e1', 'n-trigger', 'n-wait'),
      edge('e2', 'n-wait', 'n-llm'),
      edge('e3', 'n-llm', 'n-output'),
    ],
  }
}

async function seedAgent(workflow, extra = {}) {
  const agentId = new ObjectId()
  await DB().collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'Durable resume agent',
    prompt: 'Answer briefly.',
    // One-click deployment (Lane A, D5): the async/inline execute
    // calls below are personal-API-key (outside) calls, so the seeded
    // agent must be LIVE — status active with the seeded graph as its
    // deployed snapshot. Resume tests that never call /api/execute run
    // the same graph either way.
    status: 'active',
    workflow,
    deployedWorkflow: workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
}

async function seedQueuedRun(agentId, workflow, mode) {
  const runId = new ObjectId()
  await DB().collection('workflow_runs').insertOne({
    _id: runId,
    userId: USER,
    agentId: String(agentId),
    workflow,
    input: { text: 'Hello.' },
    status: 'queued',
    mode,
    startedAt: new Date(),
    createdAt: new Date(),
    steps: [],
  })
  return runId
}

async function enqueueOrchestrateJob(agentId, runId, mode) {
  return enqueueRun(
    { userId: USER, agentId: String(agentId), runId: String(runId), engine: 'orchestrate', input: 'Hello.', mode },
    DB(),
  )
}

/** The operator fix between attempts: the stored graph's condition becomes valid. */
async function fixConditionInStoredRun(runId) {
  const run = await DB().collection('workflow_runs').findOne({ _id: runId })
  const nodes = run.workflow.nodes.map((n) =>
    n.id === 'c' ? { ...n, config: { field: 'state', operator: 'contains', value: 'Hello' } } : n,
  )
  await DB()
    .collection('workflow_runs')
    .updateOne({ _id: runId }, { $set: { 'workflow.nodes': nodes } })
}

/**
 * The crash at the boundary the queue can observe: the executor runs
 * the run to its outcome, then the worker dies before acknowledging
 * the job — processNextJob records the attempt as failed (retry).
 */
async function crashExecutor(job, db) {
  await defaultJobExecutor(job, db)
  throw new Error('WORKER_CRASH_SIMULATED')
}

async function taskCountsByTitle(runId) {
  const rows = await DB().collection('agent_tasks').find({ workflowRunId: String(runId) }).toArray()
  const counts = {}
  for (const row of rows) counts[row.title] = (counts[row.title] || 0) + 1
  return counts
}

test('durable-resume: sequential worker crash resumes from the checkpoint without re-running completed steps', async () => {
  const agentId = await seedAgent(crashGraph())
  const runId = await seedQueuedRun(agentId, crashGraph(), 'sequential')
  const job = await enqueueOrchestrateJob(agentId, runId, 'sequential')
  llmFake.__setText('Hello from the model.')

  // Worker A executes the run (AI step completes, Check fails) and
  // then dies before acknowledging the job.
  const first = await processNextJob('worker-a', { baseBackoffMs: 0, execute: crashExecutor }, DB())
  assert.strictEqual(first.processed, true, 'worker-a processed nothing')
  assert.strictEqual(first.outcome, 'retry', `the crashed job must retry, got ${first.outcome}`)
  let row = await DB().collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(row.status, 'failed', `the run after the crash is ${row.status}, not failed`)
  // R1: the always-on critic evaluates the AI step's output, so the
  // model is called twice — once for the step, once for the verdict.
  // The step itself still ran exactly once (its call is the non-critic one).
  const firstCalls = llmFake.__calls()
  assert.strictEqual(firstCalls.length, 2, `expected the AI step + its critic evaluation, got ${firstCalls.length}`)
  assert.strictEqual(firstCalls.filter((c) => !llmFake.isCriticCall(c)).length, 1, 'the AI step must have been called exactly once so far')

  // The operator fixes the condition; worker B picks the job up.
  await fixConditionInStoredRun(runId)
  const second = await processNextJob('worker-b', { baseBackoffMs: 0 }, DB())
  assert.strictEqual(second.processed, true, 'worker-b processed nothing')
  assert.strictEqual(second.outcome, 'done', `the resumed job must finish done, got ${second.outcome}`)

  row = await DB().collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(row.status, 'completed', `the resumed run is ${row.status}, not completed`)
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Start', 'AI step', 'Check', 'Answer'],
    `wrong resumed step names/order: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  assert.ok(row.steps.every((s) => s.status === 'ok'), 'not every resumed step is ok')
  // The completed LLM step was never called again: exactly one node call
  // across both attempts — its side effect fired once. (R1: the
  // critic's evaluation of that one output is the second call.)
  const resumeCalls = llmFake.__calls()
  assert.strictEqual(resumeCalls.length, 2, `expected the AI step + its critic evaluation, got ${resumeCalls.length}`)
  assert.strictEqual(
    resumeCalls.filter((c) => !llmFake.isCriticCall(c)).length,
    1,
    `the AI step was re-called on resume: ${resumeCalls.filter((c) => !llmFake.isCriticCall(c)).length} calls`,
  )
  const counts = await taskCountsByTitle(runId)
  assert.strictEqual(counts['AI step'], 1, `the completed AI step has ${counts['AI step']} task rows, not 1`)
  assert.strictEqual(counts['Start'], 1, `the completed Start step has ${counts['Start']} task rows, not 1`)

  const doneJob = await getJob(String(job._id), DB())
  assert.strictEqual(doneJob.status, 'done', `the job is ${doneJob.status}, not done`)
  assert.strictEqual(doneJob.attempts, 1, `the job took ${doneJob.attempts} attempts, not 1 retry`)

  // Checkpoints: before+after per step, and the reused AI step's
  // after-state is marked reused.
  const checkpoints = await getCheckpoints(String(runId), USER, DB())
  for (const nodeId of ['t', 'a', 'c', 'o']) {
    assert.ok(
      checkpoints.some((c) => c.nodeId === nodeId && c.phase === 'before'),
      `node ${nodeId} has no before-checkpoint`,
    )
    assert.ok(
      checkpoints.some((c) => c.nodeId === nodeId && c.phase === 'after' && c.status === 'ok'),
      `node ${nodeId} has no ok after-checkpoint`,
    )
  }
  const aiAfter = checkpoints.filter((c) => c.nodeId === 'a' && c.phase === 'after')
  assert.strictEqual(aiAfter.length, 2, `the AI step needs 2 after-checkpoints (attempt + resume), got ${aiAfter.length}`)
  assert.ok(aiAfter.some((c) => c.reused === true), 'no after-checkpoint marks the AI step as reused')

  // Req 6: the dashboard reads the same row the worker wrote.
  jwtFake.__setToken('tok-user-a')
  const res = await handle(
    req(`http://localhost:3000/api/runs/${String(runId)}`, { method: 'GET' }),
    'GET',
    [String(runId)],
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, `GET /api/runs/:id failed: ${JSON.stringify(body)}`)
  assert.strictEqual(body.status, 'completed', `the dashboard reads ${body.status}, not completed`)
  assert.ok(body.queue, 'the run detail carries no queue state')
  assert.strictEqual(body.queue.status, 'done', `the dashboard reads queue ${body.queue.status}, not done`)
})

test('durable-resume: parallel worker crash resumes without duplicating tasks (AF-003 deferral)', async () => {
  const agentId = await seedAgent(crashGraph())
  const runId = await seedQueuedRun(agentId, crashGraph(), 'parallel')
  const job = await enqueueOrchestrateJob(agentId, runId, 'parallel')
  llmFake.__setText('Hello from the model.')

  const first = await processNextJob('worker-a', { baseBackoffMs: 0, execute: crashExecutor }, DB())
  assert.strictEqual(first.outcome, 'retry', `the crashed parallel job must retry, got ${first.outcome}`)
  let row = await DB().collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(row.status, 'failed', `the parallel run after the crash is ${row.status}, not failed`)
  // R1: the always-on critic evaluates the AI step's output, so the
  // model is called twice — once for the step, once for the verdict.
  // The step itself still ran exactly once (its call is the non-critic one).
  const firstCalls = llmFake.__calls()
  assert.strictEqual(firstCalls.length, 2, `expected the AI step + its critic evaluation, got ${firstCalls.length}`)
  assert.strictEqual(firstCalls.filter((c) => !llmFake.isCriticCall(c)).length, 1, 'the AI step must have been called exactly once so far')

  await fixConditionInStoredRun(runId)
  const second = await processNextJob('worker-b', { baseBackoffMs: 0 }, DB())
  assert.strictEqual(second.outcome, 'done', `the resumed parallel job must finish done, got ${second.outcome}`)

  row = await DB().collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(row.status, 'completed', `the resumed parallel run is ${row.status}, not completed`)
  assert.deepStrictEqual(
    row.steps.map((s) => s.name),
    ['Start', 'AI step', 'Check', 'Answer'],
    `wrong parallel resumed step names/order: ${JSON.stringify(row.steps.map((s) => s.name))}`,
  )
  assert.ok(row.steps.every((s) => s.status === 'ok'), 'not every parallel resumed step is ok')
  // The completed LLM step was never called again: exactly one node call
  // across both attempts — its side effect fired once. (R1: the
  // critic's evaluation of that one output is the second call.)
  const resumeCalls = llmFake.__calls()
  assert.strictEqual(resumeCalls.length, 2, `expected the AI step + its critic evaluation, got ${resumeCalls.length}`)
  assert.strictEqual(
    resumeCalls.filter((c) => !llmFake.isCriticCall(c)).length,
    1,
    `the parallel AI step was re-called on resume: ${resumeCalls.filter((c) => !llmFake.isCriticCall(c)).length} calls`,
  )

  // The AF-003 deferral, proved: the up-front task creation did NOT
  // duplicate rows on the resumed entry — exactly one row per node.
  const counts = await taskCountsByTitle(runId)
  assert.deepStrictEqual(
    counts,
    { Start: 1, 'AI step': 1, Check: 1, Answer: 1 },
    `parallel resume duplicated task rows: ${JSON.stringify(counts)}`,
  )

  const doneJob = await getJob(String(job._id), DB())
  assert.strictEqual(doneJob.status, 'done', `the parallel job is ${doneJob.status}, not done`)
  const checkpoints = await getCheckpoints(String(runId), USER, DB())
  const aiAfter = checkpoints.filter((c) => c.nodeId === 'a' && c.phase === 'after')
  assert.ok(aiAfter.some((c) => c.reused === true), 'no parallel after-checkpoint marks the AI step as reused')
})

test('durable-resume: supervisor and team runs still refuse resume with a clear message', async () => {
  const agentId = await seedAgent(simpleGraph())
  const runId = await seedQueuedRun(agentId, simpleGraph(), 'supervisor')
  let error = null
  try {
    await resumeRun({ runId: String(runId), userId: USER })
  } catch (e) {
    error = e
  }
  assert.ok(error, 'a supervisor run resumed without an error')
  assert.match(
    String(error.message),
    /^Cannot resume: only sequential and parallel runs can be resumed/,
    `wrong refusal message: ${String(error.message)}`,
  )
  const row = await DB().collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(row.status, 'queued', `the refused run was left ${row.status}, not queued`)
})

test('durable-resume: a paused run resumes after a restart from its stored rows', async () => {
  const agentId = await seedAgent(simpleGraph())
  const runId = new ObjectId()
  await DB().collection('workflow_runs').insertOne({
    _id: runId,
    userId: USER,
    agentId: String(agentId),
    workflow: simpleGraph(),
    input: { text: 'Hello.' },
    status: 'paused',
    mode: 'sequential',
    startedAt: new Date(),
    createdAt: new Date(),
    steps: [],
  })
  // The first step already completed before the pause.
  await DB().collection('agent_tasks').insertOne({
    userId: USER,
    workflowRunId: String(runId),
    agentId: String(agentId),
    title: 'Start',
    description: '',
    input: {},
    status: 'completed',
    output: 'Hello.',
    dependsOnTaskIds: [],
    retryCount: 0,
    maxRetries: 3,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  llmFake.__setText('TEST-LLM-ANSWER')

  // "Restart": a fresh resumeRun call, with no in-memory state carried
  // over — the run's rows in Mongo are the whole checkpoint.
  const result = await resumeRun({ runId: String(runId), userId: USER })
  assert.strictEqual(result.status, 'completed', `the resumed paused run is ${result.status}, not completed`)
  // R1: the always-on critic evaluates the resumed AI step's output —
  // the resume calls the model twice (step + verdict), the step once.
  const resumeCalls = llmFake.__calls()
  assert.strictEqual(resumeCalls.length, 2, `expected the AI step + its critic evaluation, got ${resumeCalls.length}`)
  assert.strictEqual(resumeCalls.filter((c) => !llmFake.isCriticCall(c)).length, 1, 'the resume must call the model once (AI step)')
  const counts = await taskCountsByTitle(runId)
  assert.strictEqual(counts['Start'], 1, `the completed Start step was re-run: ${counts['Start']} rows`)
  const row = await DB().collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(row.status, 'completed', `the paused run's row is ${row.status}, not completed`)
})

test('durable-resume: a waiting run survives a restart in Mongo and resumes with no in-memory state', async () => {
  const graph = waitGraph()
  const agentId = await seedAgent(graph, { llmProvider: 'google', model: 'agent-model-durable-1' })
  const seedItem = itemFromText('Hello, resumed run.')
  const executionId = await saveWaitingExecution(
    {
      executionId: new ObjectId().toHexString(),
      workflowId: String(agentId),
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
    DB(),
  )
  const waiting = await getWaitingExecution(executionId, DB())
  assert.ok(waiting, 'the seeded waiting row was not found')

  // "Restart": nothing is carried over — the resume reads only the row.
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await resumeWaitingExecution(waiting)
  assert.strictEqual(result.status, 'success', `the resumed waiting run did not succeed: ${JSON.stringify(result.nodeResults)}`)
  assert.ok(itemsToText(result.output).includes('TEST-LLM-ANSWER'), 'the resumed waiting run did not answer')
  assert.strictEqual(await getWaitingExecution(executionId, DB()), null, 'the waiting row was not deleted by the resume')
})

test('durable-resume: a queued job survives a worker death via lease expiry and recovery', async () => {
  const t0 = new Date(Date.now() + 5_000)
  const job = await enqueueRun(
    { userId: USER, agentId: 'agent-1', engine: 'orchestrate', input: 'Hello.' },
    DB(),
  )
  const claimed = await claimNextJob('worker-a', { leaseMs: 10_000, now: t0 }, DB())
  assert.ok(claimed, 'worker-a claimed nothing')
  // Worker A dies: no heartbeat, no acknowledgement. Time passes.
  assert.deepStrictEqual(
    await recoverStaleJobs({ now: new Date(t0.getTime() + 60_000) }, DB()),
    { requeued: 1, completed: 0 },
    'the dead worker’s job was not recovered',
  )
  // Worker B picks it up and finishes it (trivial executor: the job
  // itself is the unit under test here, not a run). The pinned `now`
  // is the recovery time, when the job became due again.
  const done = await processNextJob(
    'worker-b',
    { baseBackoffMs: 0, now: new Date(t0.getTime() + 60_000), execute: async () => ({ status: 'completed' }) },
    DB(),
  )
  assert.strictEqual(done.processed, true, 'worker-b processed nothing')
  assert.strictEqual(done.outcome, 'done', `worker-b did not finish the recovered job: ${done.outcome}`)
  assert.strictEqual((await getJob(String(job._id), DB())).status, 'done', 'the recovered job is not done')
})

test('durable-resume: POST /api/execute async:true enqueues (202) and the worker runs it; BYOK cannot queue', async () => {
  const agentId = await seedAgent(simpleGraph())
  llmFake.__setText('TEST-LLM-ANSWER')
  const rawKey = 'test-api-key-phase3-durable'
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex')
  await DB().collection('personal_api_keys').insertOne({
    userId: USER,
    keyHash,
    name: 'test key',
    createdAt: new Date(),
  })
  const callExecute = (body) =>
    executeRoute.POST(
      req('http://localhost:3000/api/execute', {
        headers: { Authorization: `Bearer ${rawKey}`, 'x-forwarded-for': '203.0.113.7' },
        body,
      }),
    )

  // Async: the request ends at once with a 202 and no run yet.
  const queuedRes = await callExecute({ agentId: String(agentId), input: 'Hello.', async: true })
  const queuedBody = await readJson(queuedRes)
  assert.strictEqual(queuedRes.status, 202, `async execute did not return 202: ${JSON.stringify(queuedBody)}`)
  assert.strictEqual(queuedBody.queued, true, 'the async response does not say queued')
  assert.ok(queuedBody.jobId, 'the async response carries no jobId')
  assert.strictEqual(queuedBody.runId, null, 'the async response must not invent a run id yet')

  // The worker runs it: the run row appears with status 'success'
  // (the runWorkflow vocabulary) and the job finishes done.
  const worked = await processNextJob('worker-exec', { baseBackoffMs: 0 }, DB())
  assert.strictEqual(worked.processed, true, 'the worker processed nothing')
  assert.strictEqual(worked.outcome, 'done', `the async job did not finish done: ${worked.outcome}`)
  const doneJob = await getJob(queuedBody.jobId, DB())
  assert.strictEqual(doneJob.status, 'done', `the async job is ${doneJob.status}, not done`)
  assert.ok(doneJob.result && doneJob.result.runId, 'the finished job links no run id')
  const runRow = await DB().collection('workflow_runs').findOne({ _id: new ObjectId(doneJob.result.runId) })
  assert.ok(runRow, 'the worker’s run row is missing')
  assert.strictEqual(runRow.status, 'success', `the async run row is ${runRow.status}, not success`)

  // A pasted caller key cannot be queued: keys are never persisted.
  const byokRes = await callExecute({
    agentId: String(agentId),
    input: 'Hello.',
    async: true,
    agentKey: { provider: 'google', key: 'test-browser-key-1111', model: 'gemini-3.5-flash-lite' },
  })
  const byokBody = await readJson(byokRes)
  assert.strictEqual(byokRes.status, 400, `async + BYOK must be 400, got ${byokRes.status}: ${JSON.stringify(byokBody)}`)
  assert.strictEqual(
    await DB().collection('execution_queue').countDocuments({ status: 'queued' }),
    0,
    'the refused async call still enqueued a job',
  )

  // Without async the route still executes inline — the sandbox path.
  const inlineRes = await callExecute({ agentId: String(agentId), input: 'Hello.' })
  const inlineBody = await readJson(inlineRes)
  assert.strictEqual(inlineRes.status, 200, `inline execute failed: ${JSON.stringify(inlineBody)}`)
  assert.strictEqual(inlineBody.executed, true, 'the inline run did not execute')
  assert.ok(String(inlineBody.output).includes('TEST-LLM-ANSWER'), 'the inline run did not answer')
})
