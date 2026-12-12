/**
 * Human approvals are REMOVED (eval-fix R3 - the user's order: "no human
 * approvals at all agent would do it himself").
 *
 * What this file now proves, against the rewritten behaviour:
 * (a) A run whose agent row still carries the legacy
 *     `humanApprovalRequired: true` field completes on its own - the
 *     field is ignored, the run never pauses, and zero
 *     `approval_requests` rows are created (sequential AND parallel).
 * (b) The approval surfaces are gone: the approvals API handler, the
 *     dashboard approvals page, the approval manager and the approval
 *     request model no longer exist as files; the API dispatcher
 *     answers /api/approvals/* with a JSON 404; the sidebar carries no
 *     approvals entry and the shell title for the old route is the
 *     generic fallback.
 * (c) The maker no longer inserts an approval wait node when the user
 *     asks for approval - the deterministic planner, the generated
 *     definition, and both generate prompts agree; asking the autopilot
 *     editor for an approval is refused in plain words. Time/webhook
 *     waits are legitimate automation and stay valid.
 * (d) A previously-paused run (stored `paused` status, no approval row
 *     at all) resumes via `resumeRun` and completes - crash/queue
 *     recovery with zero approval awareness.
 *
 * Stored `approval_requests` rows from before the removal are left
 * untouched in the database (no migration deletes user data); the code
 * simply never creates a new one. Run history in `execution_events` /
 * shared context is the only record-keeping that remains.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { orchestrate, resumeRun } = require('@/lib/orchestration/orchestrator')
const { planWorkflow } = require('@/lib/ai/planner')
const { generateWorkflowFromPrompt } = require('@/lib/ai/workflow-generator')
const { parseEditIntent } = require('@/lib/ai/workflow-editor')
const { GENERATE_SYSTEM_PROMPT } = require('@/lib/workflow/generate')
const { MAKER_SKILL_PROMPT } = require('@/lib/workflow/makerSkill')
const { NAV_ITEMS } = require('@/components/ui/Sidebar')
const { getPageTitle, getPageShortTitle } = require('@/components/layout/DashboardLayout')
const api = require('@/app/api/[[...path]]/route')

const REPO_ROOT = path.resolve(__dirname, '../../..')
const srcExists = (rel) => fs.existsSync(path.join(REPO_ROOT, rel))

const APPROVAL_PROMPT =
  'Build an automation that receives customer emails, categorises them, checks our knowledge base, drafts replies and asks me before sending.'

async function approvalRowCount() {
  const rows = await dbFake.__db.collection('approval_requests').find({}).toArray()
  return rows.length
}

function twoStepGraph() {
  return {
    nodes: [
      { id: 'n1', name: 'Step one', type: 'llm', description: 'first step' },
      { id: 'n2', name: 'Step two', type: 'llm', description: 'second step' },
    ],
    edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
  }
}

async function seedLegacyGatedAgent(graph) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Legacy gated worker',
    role: 'researcher',
    workflow: graph,
    status: 'active',
    // Legacy row: the field used to gate the run. It must be ignored now.
    humanApprovalRequired: true,
    createdAt: new Date(),
  })
  return agentId
}

function pathOf(url) {
  return new URL(url).pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean)
}

async function dispatch(method, url, body) {
  const res = await api[method](
    req(url, { method, body }),
    { params: Promise.resolve({ path: pathOf(url) }) },
  )
  return { res, body: await readJson(res) }
}

// -- (a) a legacy approval-required agent runs to completion --------------

test('approvals removed: a run with legacy humanApprovalRequired completes without pausing', async () => {
  const db = dbFake.__db
  llmFake.__setText('step answer')
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedLegacyGatedAgent(twoStepGraph())

  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'do the work',
    userId: jwtFake.USER_A_ID,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `run paused or failed: ${JSON.stringify(result)}`)
  const run = await db
    .collection('workflow_runs')
    .find({ userId: jwtFake.USER_A_ID, agentId: agentId.toHexString() })
    .toArray()
  assert.ok(run.length >= 1, 'no run row was recorded')
  assert.strictEqual(run[run.length - 1].status, 'completed')
  assert.strictEqual(await approvalRowCount(), 0, 'the run created an approval_requests row')
})

test('approvals removed: the legacy flag does not fail a parallel run either', async () => {
  llmFake.__setText('step answer')
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedLegacyGatedAgent(twoStepGraph())

  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'do the work in parallel',
    userId: jwtFake.USER_A_ID,
    mode: 'parallel',
  })
  assert.strictEqual(result.status, 'completed', `parallel run did not complete: ${JSON.stringify(result)}`)
  assert.strictEqual(await approvalRowCount(), 0, 'the parallel run created an approval_requests row')
})

// -- (b) the approval surfaces are gone -----------------------------------

test('approvals removed: the approvals handler, page, manager and model files are gone', () => {
  for (const rel of [
    'src/app/api/approvals/[[...path]]/handler.ts',
    'src/app/dashboard/approvals/page.tsx',
    'src/lib/orchestration/approvalManager.ts',
    'src/lib/mongo/approvalRequests.ts',
  ]) {
    assert.strictEqual(srcExists(rel), false, `${rel} still exists`)
  }
})

test('approvals removed: /api/approvals/* is a JSON 404 through the dispatcher', async () => {
  const approve = await dispatch(
    'POST',
    `http://localhost:3000/api/approvals/${new ObjectId().toHexString()}/approve`,
    {},
  )
  assert.strictEqual(approve.res.status, 404, JSON.stringify(approve.body))
  assert.strictEqual(approve.body.error, 'Not found')
  const list = await dispatch('GET', 'http://localhost:3000/api/approvals', undefined)
  assert.strictEqual(list.res.status, 404, JSON.stringify(list.body))
  assert.strictEqual(list.body.error, 'Not found')
})

test('approvals removed: no sidebar entry and no shell title for the old route', () => {
  assert.ok(
    !NAV_ITEMS.some((item) => item.href === '/dashboard/approvals'),
    'the sidebar still links to /dashboard/approvals',
  )
  assert.ok(
    !NAV_ITEMS.some((item) => /approval/i.test(item.name)),
    'the sidebar still names an approvals entry',
  )
  assert.strictEqual(getPageTitle('/dashboard/approvals'), 'Overview')
  assert.strictEqual(getPageShortTitle('/dashboard/approvals'), 'Overview')
})

// -- (c) the maker inserts no approval wait node ---------------------------

test('approvals removed: the maker plans no approval wait node when asked for approval', () => {
  const plan = planWorkflow(APPROVAL_PROMPT)
  const keys = plan.requirements.map((r) => r.key)
  assert.ok(!keys.includes('approval'), 'the plan still names an approval requirement')
  assert.ok(
    !plan.steps.some((s) => s.type === 'wait'),
    'the plan still contains a wait step for approval',
  )
  const generated = generateWorkflowFromPrompt(APPROVAL_PROMPT)
  assert.strictEqual(generated.ok, true, generated.ok ? '' : generated.error)
  assert.ok(
    !generated.definition.nodes.some((n) => n.type === 'wait' && n.config?.resumeKind === 'form'),
    'the generated workflow still contains an approval wait node',
  )
  assert.ok(
    !generated.definition.nodes.some((n) => n.name === 'Wait for Approval'),
    'the generated workflow still contains a "Wait for Approval" step',
  )
})

test('approvals removed: the generate prompts carry the no-approval rule, not the old rule', () => {
  assert.doesNotMatch(GENERATE_SYSTEM_PROMPT, /APPROVAL RULE: when the user asks for approval/)
  assert.doesNotMatch(MAKER_SKILL_PROMPT, /APPROVAL RULE: when the user asks for approval/)
  assert.match(GENERATE_SYSTEM_PROMPT, /NO-APPROVAL RULE/)
  assert.match(MAKER_SKILL_PROMPT, /NO-APPROVAL RULE/)
  // Time/webhook waits are legitimate automation and stay valid.
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('config.resumeKind "time"'),
    'the generate prompt no longer documents time waits',
  )
})

test('approvals removed: asking the autopilot editor for an approval is refused in plain words', () => {
  const generated = generateWorkflowFromPrompt(
    'Receive customer emails, categorise them, check our knowledge base and draft replies.',
  )
  assert.strictEqual(generated.ok, true, generated.ok ? '' : generated.error)
  const before = generated.definition
  assert.ok(!before.nodes.some((n) => n.type === 'wait'), 'fixture has a wait node already')
  const parsed = parseEditIntent('add an approval before sending', before)
  assert.ok('error' in parsed, 'asking for an approval still parses into a patch')
  assert.match(parsed.error, /no longer exist/i, `wrong refusal: ${parsed.error}`)
  assert.ok(
    !before.nodes.some((n) => n.type === 'wait' && n.config?.resumeKind === 'form'),
    'the definition gained an approval wait node',
  )
})

// -- (d) a previously-paused run resumes with zero approval awareness ------

test('approvals removed: a previously-paused run resumes via resumeRun and completes', async () => {
  const db = dbFake.__db
  llmFake.__setText('TEST-LLM-ANSWER')
  jwtFake.__setToken('tok-user-a')

  const graph = {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger' },
      { id: 'l', name: 'AI step', type: 'llm', config: { systemPrompt: 'Answer briefly.' } },
      { id: 'o', name: 'Answer', type: 'output' },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'l' },
      { id: 'e2', source: 'l', target: 'o' },
    ],
  }
  const agentId = new ObjectId()
  await db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Worker',
    role: 'researcher',
    workflow: graph,
    status: 'active',
    createdAt: new Date(),
  })
  const runId = new ObjectId()
  await db.collection('workflow_runs').insertOne({
    _id: runId,
    userId: jwtFake.USER_A_ID,
    agentId: String(agentId),
    workflow: graph,
    input: { text: 'resume me' },
    status: 'paused',
    mode: 'sequential',
    startedAt: new Date(),
    createdAt: new Date(),
    steps: [],
  })
  await db.collection('agent_tasks').insertOne({
    userId: jwtFake.USER_A_ID,
    workflowRunId: String(runId),
    agentId: String(agentId),
    title: 'Start',
    description: '',
    input: {},
    status: 'completed',
    output: 'resume me',
    dependsOnTaskIds: [],
    retryCount: 0,
    maxRetries: 3,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  // No approval row exists for this run at all - the pause predates the
  // removal (or came from a crash), and resume must not look for one.
  assert.strictEqual(await approvalRowCount(), 0, 'an approval row was seeded by mistake')

  const result = await resumeRun({ runId: String(runId), userId: jwtFake.USER_A_ID })
  assert.strictEqual(result.status, 'completed', `the resumed run is ${result.status}, not completed`)
  const run = await db.collection('workflow_runs').findOne({ _id: runId })
  assert.strictEqual(run.status, 'completed', `the paused run's row is ${run.status}, not completed`)
  assert.strictEqual(await approvalRowCount(), 0, 'the resume created an approval_requests row')
  const stepOneDone = await db
    .collection('agent_tasks')
    .find({ userId: jwtFake.USER_A_ID, workflowRunId: String(runId), title: 'Start', status: 'completed' })
    .toArray()
  assert.strictEqual(stepOneDone.length, 1, 'the completed step ran again instead of being skipped')
})
