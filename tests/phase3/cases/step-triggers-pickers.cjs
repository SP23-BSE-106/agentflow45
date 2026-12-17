/**
 * Step triggers / pickers contract tests (Lane E, step-data-access).
 *
 * Fixed behaviour under test:
 * - M10 (D2a): webhook and schedule descriptions carry NO properties —
 *   the five webhook fields and four schedule fields were dead (nothing
 *   reads them), so the panel no longer offers them. The descriptions
 *   themselves stay registered (palette entries, defaults, webhook flag).
 * - M11: `manualTrigger` / `executeWorkflowTrigger` run through the item
 *   executor — they alias the sibling `manual` pass-through executor, so
 *   a graph containing one no longer aborts with "not supported".
 *   (On the base copy both spellings threw at the first such node.)
 * - M13: a PATCH whose workflow carries graph-level `pinData` /
 *   `variables` / `errorWorkflowId` stores them verbatim and GET returns
 *   them — the payload shape `buildWorkflowPayload` now emits.
 * - M18 (Ask half): GET /api/agents lists the user's agents with id +
 *   name and no key material — the data source for the teammate picker;
 *   the Ask description's `to` field is still the string key the picker
 *   writes the agent id into. (The Execute Workflow picker lives in
 *   descriptions/flow.ts — Lane D's file, not this lane's — so it is
 *   NOT asserted here.)
 * - M19 (D4a): ghost types `tool` / `memory` have no registry entry, and
 *   a guest workflow naming one is still refused honestly (untrusted
 *   input can still carry the strings even though the union dropped them).
 * - M20: Ask-a-teammate's group is `team` and it lists under that group.
 *
 * These are UNIT tests: direct calls to the registry, the item executor,
 * the agents handlers and guest validation through the phase-3
 * harness/fakes (no live LLM, no server, no browser). The builder-panel
 * rendering (sidebar group, picker dropdown, payload builder) is covered
 * by the static checks in tests/phase0/test.ts — a React page cannot be
 * required here — and by the merge gate's live proofs.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/step-triggers-pickers.cjs
 * Wiring into the full suite is a merge-lane step: add
 *   require('./cases/step-triggers-pickers.cjs')
 * to tests/phase3/run.cjs (out of this lane's file scope).
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const { test, req, readJson, assert, run } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const { getNodeType, listNodeTypes } = require('@/lib/nodes/index')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromJson } = require('@/lib/nodes/items')
const { validateGuestWorkflow } = require('@/lib/workflow/guestValidation')
const agents = require('@/app/api/agents/handler')
const agentById = require('@/app/api/agents/[id]/handler')

// ── M10: dead webhook/schedule panel fields removed ─────────────────────

test('M10: webhook and schedule descriptions carry no properties', () => {
  assert.deepStrictEqual(getNodeType('webhook').properties, [], 'webhook must have no panel fields')
  assert.deepStrictEqual(getNodeType('schedule').properties, [], 'schedule must have no panel fields')
  // The descriptions themselves survive: palette entries, defaults, flag.
  assert.strictEqual(getNodeType('webhook').webhooks, true, 'webhook still declares webhooks')
  assert.deepStrictEqual(getNodeType('webhook').defaults, { name: 'Webhook' })
  assert.deepStrictEqual(getNodeType('schedule').defaults, { name: 'Schedule Trigger' })
  assert.deepStrictEqual(
    listNodeTypes('trigger').map((d) => d.name).sort(),
    ['errorTrigger', 'executeWorkflowTrigger', 'formTrigger', 'manualTrigger', 'schedule', 'webhook'],
    'all six trigger types still list under the trigger group',
  )
  // No over-removal: formTrigger keeps the fields something actually reads.
  assert.ok(
    getNodeType('formTrigger').properties.some((p) => p.name === 'formFields'),
    'formTrigger must keep formFields',
  )
})

// ── M11: manualTrigger / executeWorkflowTrigger run ─────────────────────

test('M11: a graph with only a manualTrigger node runs (pass-through)', async () => {
  const graph = {
    nodes: [{ id: 't', name: 'Manual', type: 'manualTrigger', description: '', config: {} }],
    edges: [],
  }
  const result = await executeWorkflowItems(graph, [itemFromJson({ hello: 'world' })], { userId: 'user-a' })
  assert.strictEqual(result.status, 'success', JSON.stringify(result.nodeResults))
  assert.strictEqual(result.nodeResults.length, 1)
  assert.strictEqual(result.nodeResults[0].ok, true)
  assert.strictEqual(result.nodeResults[0].type, 'manualTrigger')
  assert.deepStrictEqual(result.output[0].json, { hello: 'world' }, 'seed items pass through unchanged')
})

test('M11: a graph with only an executeWorkflowTrigger node runs (pass-through)', async () => {
  const graph = {
    nodes: [{ id: 't', name: 'Sub-flow entry', type: 'executeWorkflowTrigger', description: '', config: {} }],
    edges: [],
  }
  const result = await executeWorkflowItems(graph, [itemFromJson({ from: 'caller' })], { userId: 'user-a' })
  assert.strictEqual(result.status, 'success', JSON.stringify(result.nodeResults))
  assert.strictEqual(result.nodeResults.length, 1)
  assert.strictEqual(result.nodeResults[0].ok, true)
  assert.strictEqual(result.nodeResults[0].type, 'executeWorkflowTrigger')
  assert.deepStrictEqual(result.output[0].json, { from: 'caller' }, "the caller's items pass through unchanged")
})

test('M11: manualTrigger entry flows into a downstream legacy node', async () => {
  const graph = {
    nodes: [
      { id: 't', name: 'Manual', type: 'manualTrigger', description: '', config: {} },
      { id: 'o', name: 'Output', type: 'output', description: '', config: {} },
    ],
    edges: [{ id: 'e1', source: 't', target: 'o' }],
  }
  const result = await executeWorkflowItems(graph, [itemFromJson({ hello: 'world' })], { userId: 'user-a' })
  assert.strictEqual(result.status, 'success', JSON.stringify(result.nodeResults))
  assert.strictEqual(result.nodeResults.length, 2)
  assert.ok(result.nodeResults.every((r) => r.ok), 'every node runs')
  assert.deepStrictEqual(result.output[0].json, { hello: 'world' })
})

// ── M13: graph-level fields survive PATCH and GET ───────────────────────

async function seedAgent() {
  jwtFake.__setToken('tok-user-a')
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Lane E Agent',
    workflow: {
      nodes: [
        { id: 't', name: 'Trigger', type: 'trigger', description: '', config: {} },
        { id: 'o', name: 'Output', type: 'output', description: '', config: {} },
      ],
      edges: [{ id: 'e1', source: 't', target: 'o' }],
    },
    status: 'draft',
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

test('M13: PATCH stores pinData/variables/errorWorkflowId and GET returns them', async () => {
  const agentId = await seedAgent()
  const workflow = {
    nodes: [
      { id: 't', name: 'Trigger', type: 'trigger', description: '', config: {} },
      { id: 'o', name: 'Output', type: 'output', description: '', config: {} },
    ],
    edges: [{ id: 'e1', source: 't', target: 'o' }],
    pinData: { t: [{ json: { pinned: true }, pairedItem: 0 }] },
    variables: { greeting: 'hello' },
    errorWorkflowId: new ObjectId().toHexString(),
  }
  const patched = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId}`, { method: 'PATCH', body: { workflow } }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const patchBody = await readJson(patched)
  assert.strictEqual(patched.status, 200, JSON.stringify(patchBody))
  const stored = dbFake.__dump('agents')[0]
  assert.deepStrictEqual(stored.workflow.pinData, workflow.pinData, 'pinData must be stored')
  assert.deepStrictEqual(stored.workflow.variables, workflow.variables, 'variables must be stored')
  assert.strictEqual(stored.workflow.errorWorkflowId, workflow.errorWorkflowId, 'errorWorkflowId must be stored')

  const got = await agentById.GET(
    req(`http://localhost:3000/api/agents/${agentId}`, { method: 'GET' }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const gotBody = await readJson(got)
  assert.strictEqual(got.status, 200, JSON.stringify(gotBody))
  assert.deepStrictEqual(gotBody.workflow.pinData, workflow.pinData, 'GET must return pinData')
  assert.deepStrictEqual(gotBody.workflow.variables, workflow.variables, 'GET must return variables')
  assert.strictEqual(gotBody.workflow.errorWorkflowId, workflow.errorWorkflowId, 'GET must return errorWorkflowId')
})

// ── M18 (Ask half): the teammate picker's data source ──────────────────

test('M18: GET /api/agents lists the user\'s agents for the teammate picker', async () => {
  jwtFake.__setToken('tok-user-a')
  const db = dbFake.__db
  await db.collection('agents').insertOne({
    _id: new ObjectId(),
    userId: jwtFake.USER_A_ID,
    name: 'Teammate One',
    role: 'researcher',
    createdAt: new Date(),
  })
  await db.collection('agents').insertOne({
    _id: new ObjectId(),
    userId: jwtFake.USER_A_ID,
    name: 'Teammate Two',
    createdAt: new Date(),
  })
  await db.collection('agents').insertOne({
    _id: new ObjectId(),
    userId: jwtFake.USER_B_ID,
    name: 'Someone Else',
    createdAt: new Date(),
  })
  const res = await agents.GET(req('http://localhost:3000/api/agents', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.length, 2, 'only the caller\'s own agents are listed')
  assert.deepStrictEqual(
    body.map((a) => a.name).sort(),
    ['Teammate One', 'Teammate Two'],
  )
  assert.ok(body.every((a) => typeof a._id === 'string' && a._id), 'each listed agent carries its id')
  assert.ok(body.every((a) => !('userApiKey' in a)), 'no key material leaks into the list')
})

test('M18: Ask description still exposes `to` as the string key the picker writes', () => {
  const ask = getNodeType('ask')
  const to = ask.properties.find((p) => p.name === 'to')
  assert.ok(to, 'ask must have a `to` property')
  assert.strictEqual(to.type, 'string', 'picker stores the agent id into the same `to` key')
})

// ── M19: ghost types gone from the registry; guests refused honestly ────

test('M19: tool/memory have no registry entry', () => {
  assert.strictEqual(getNodeType('tool'), undefined, 'tool must not be registered')
  assert.strictEqual(getNodeType('memory'), undefined, 'memory must not be registered')
  assert.ok(!listNodeTypes().some((d) => d.name === 'tool' || d.name === 'memory'))
})

test('M19: a guest workflow naming tool/memory is refused honestly', () => {
  for (const type of ['tool', 'memory']) {
    const result = validateGuestWorkflow({
      nodes: [{ id: 'n1', name: 'Ghost', type, description: '' }],
      edges: [],
    })
    assert.ok(result.error, `${type} must be refused`)
    assert.ok(
      result.error.includes('not supported'),
      `${type} refusal must say not supported, got: ${result.error}`,
    )
  }
})

// ── M20: Ask-a-teammate lists under the team group ──────────────────────

test('M20: Ask another agent lists under Connected agents; legacy ask is hidden', () => {
  assert.strictEqual(getNodeType('executeWorkflow').displayName, 'Ask another agent')
  assert.ok(getNodeType('executeWorkflow').group.includes('agent'), 'ask group must be agent')
  assert.ok(
    listNodeTypes('agent').some((d) => d.name === 'executeWorkflow'),
    'Ask another agent must list under Connected agents',
  )
  assert.ok(getNodeType('ask'), 'legacy ask still resolves for saved graphs')
  assert.ok(
    !listNodeTypes().some((d) => d.name === 'ask'),
    'legacy ask must not list in the palette (one connected-agent step)',
  )
})

if (require.main === module) {
  run()
}
