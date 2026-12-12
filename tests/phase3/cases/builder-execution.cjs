/**
 * Builder execution cases (R5, eval-fix Lane 4).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - (a) History reaches the item-executor branch (the D3 fix): a
 *   registry-node graph run through `runWorkflow` keeps conversation
 *   history — the follow-up question's LLM prompt carries the previous
 *   turn, so the model answers from it instead of as a fresh question.
 *   The same holds calling `executeWorkflowItems` directly, and the
 *   control (no history passed) proves the turn arrived through the
 *   threaded history, not through the input text.
 * - (b) The builder's Run check refuses a step no engine can run:
 *   `isExecutableNodeType` is false for the ghost types `tool` /
 *   `memory` and for unknown spellings, and true for every registry
 *   description and every legacy type — and the check's own decision
 *   inputs (canvas display name + machine name -> persisted type via
 *   `toPersistedType`) resolve a ghost machine name to non-executable
 *   even when its display name looks known.
 * - (c) Guest limits fail fast and name what guests cannot run:
 *   `guestBlockedReason` is null for the six guest types and a
 *   plain-words reason for every registry/integration type and for
 *   `tool` / `memory`; `validateGuestWorkflow` refuses a
 *   registry/integration graph; and POST /api/execute as a guest with
 *   an integration step returns 400 with that message and records
 *   nothing.
 *
 * What is NOT covered here, honestly: the in-browser click-through of
 * the builder's Run button itself (handleRun lives in the client page
 * and cannot run under this harness) — the cases prove the exact
 * predicates and mappings handleRun decides on, and the coordinator's
 * live smoke (G4) covers the click.
 *
 * Runs under tests/phase3/run.cjs (npm run test:phase3) and standalone:
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node /tmp/run-builder-execution.cjs   (sets the phase-3 env, loads
 *   tests/phase3/hooks.cjs, this file, then the harness runner)
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText } = require('@/lib/nodes/items')
const { isExecutableNodeType, isKnownNodeType } = require('@/lib/workflow/canonical')
const { listNodeTypes } = require('@/lib/nodes/registry')
require('@/lib/nodes/index')
const { toPersistedType } = require('@/lib/workflow/kimiEngine')
const {
  guestBlockedReason,
  validateGuestWorkflow,
  GUEST_NODE_TYPES,
} = require('@/lib/workflow/guestValidation')
const executeRoute = require('@/app/api/execute/handler')

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const PRIOR_TURN = 'My dog is called Rover.'
const FOLLOW_UP = 'What is my dog called?'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

/**
 * Registry graph: trigger -> code (pass-through) -> LLM -> output. The
 * code node is a registry type, so runWorkflow routes this graph to the
 * item executor — the path that used to drop history (D3).
 */
function registryGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('c', 'Pass', 'code', { code: 'return items;' }),
      node('l', 'Answer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Finish', 'output'),
    ],
    edges: [edge('e1', 't', 'c'), edge('e2', 'c', 'l'), edge('e3', 'l', 'o')],
  }
}

function historyTurns() {
  return [
    { role: 'user', text: PRIOR_TURN },
    { role: 'assistant', text: 'Rover is a lovely name for a dog.' },
  ]
}

function llmPrompts() {
  return llmFake.__calls().map((call) => String(call.prompt ?? ''))
}

async function seedAgent(workflow) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'History Agent',
    prompt: 'You are History Agent.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

// ── (a) History reaches the item-executor branch ───────────────────────

test('builder-execution (a): item executor threads history into the LLM prompt', async () => {
  const result = await executeWorkflowItems(registryGraph(), [itemFromText(FOLLOW_UP)], {
    userId: USER,
    history: historyTurns(),
  })
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  const prompts = llmPrompts()
  assert.ok(prompts.length > 0, 'the LLM was never called')
  assert.ok(
    prompts.some((prompt) => prompt.includes(PRIOR_TURN)),
    `no LLM prompt carries the previous turn: ${JSON.stringify(prompts)}`,
  )
  assert.ok(
    prompts.some((prompt) => prompt.includes('Previous conversation:')),
    `no LLM prompt carries the history block: ${JSON.stringify(prompts)}`,
  )
})

test('builder-execution (a): runWorkflow routes a registry graph to the item executor and keeps history', async () => {
  const agentId = await seedAgent(registryGraph())
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: FOLLOW_UP,
    history: historyTurns(),
  })
  assert.strictEqual(result.ok, true, `registry run failed: ${result.error}`)
  assert.ok(result.output.includes('TEST-LLM-ANSWER'), `run output missing LLM answer: ${result.output}`)
  const prompts = llmPrompts()
  assert.ok(
    prompts.some((prompt) => prompt.includes(PRIOR_TURN)),
    `registry run's LLM prompt drops the previous turn: ${JSON.stringify(prompts)}`,
  )
})

test('builder-execution (a) control: without history the previous turn never reaches the prompt', async () => {
  const agentId = await seedAgent(registryGraph())
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: FOLLOW_UP,
  })
  assert.strictEqual(result.ok, true, `control run failed: ${result.error}`)
  const prompts = llmPrompts()
  assert.ok(prompts.length > 0, 'the LLM was never called')
  assert.ok(
    !prompts.some((prompt) => prompt.includes('Rover')),
    `control run leaked the previous turn into a prompt: ${JSON.stringify(prompts)}`,
  )
})

// ── (b) The Run check refuses steps no engine can run ──────────────────

test('builder-execution (b): ghost and unknown types are not executable; every real type is', () => {
  for (const ghost of ['tool', 'memory']) {
    assert.strictEqual(isExecutableNodeType(ghost), false, `'${ghost}' must not be executable`)
    assert.strictEqual(isKnownNodeType(ghost), false, `'${ghost}' must not be a known type`)
  }
  assert.strictEqual(isExecutableNodeType('not-a-type'), false, 'an unknown spelling must not be executable')
  for (const desc of listNodeTypes()) {
    assert.strictEqual(
      isExecutableNodeType(desc.name),
      true,
      `registry type '${desc.name}' must be executable (it has an item-executor entry)`,
    )
  }
  for (const legacy of ['trigger', 'llm', 'rag', 'api', 'condition', 'output']) {
    assert.strictEqual(isExecutableNodeType(legacy), true, `legacy type '${legacy}' must be executable`)
  }
  // Aliases resolve to their executable canonical name.
  assert.strictEqual(isExecutableNodeType('http'), true, "'http' must resolve to executable httpRequest")
  assert.strictEqual(isExecutableNodeType('manual'), true, "'manual' must resolve to executable manualTrigger")
})

test('builder-execution (b): the check decides on the persisted type, so a known display name cannot hide a ghost step', () => {
  // A canvas step showing a known display name ("HTTP Request") but
  // persisting as a ghost machine name ('tool') — the shape a saved
  // ghost step loads as — must be refused, not run.
  const ghostPersisted = toPersistedType('HTTP Request', 'tool')
  assert.strictEqual(ghostPersisted, 'tool', `ghost step must persist as 'tool', got '${ghostPersisted}'`)
  assert.strictEqual(isExecutableNodeType(ghostPersisted), false, 'a ghost persisted type must be refused by the check')
  // The same display name with its real machine name runs.
  assert.strictEqual(isExecutableNodeType(toPersistedType('HTTP Request', 'httpRequest')), true)
  assert.strictEqual(isExecutableNodeType(toPersistedType('LLM Node', undefined)), true)
  assert.strictEqual(isExecutableNodeType(toPersistedType('Unknown', undefined)), false)
})

// ── (c) Guest limits fail fast, naming what guests cannot run ──────────

test('builder-execution (c): guestBlockedReason allows the six guest types and refuses the rest in plain words', () => {
  for (const type of GUEST_NODE_TYPES) {
    assert.strictEqual(guestBlockedReason(type), null, `guest type '${type}' must not be refused`)
  }
  for (const type of ['code', 'http', 'httpRequest', 'set', 'if', 'wait', 'slack', 'gmail', 'googleSheets', 'executeWorkflow', 'schedule', 'webhook']) {
    const reason = guestBlockedReason(type)
    assert.ok(typeof reason === 'string' && reason.length > 0, `'${type}' must have a guest refusal reason`)
    assert.ok(/guests cannot|log in/i.test(reason), `guest reason for '${type}' must say guests cannot run it: ${reason}`)
  }
  for (const ghost of ['tool', 'memory']) {
    const reason = guestBlockedReason(ghost)
    assert.ok(
      typeof reason === 'string' && /not supported by the execution engine/.test(reason),
      `ghost type '${ghost}' must be refused as unsupported, got: ${reason}`,
    )
  }
})

test('builder-execution (c): validateGuestWorkflow refuses a registry/integration graph up front', () => {
  const graph = {
    name: 'Guest workflow',
    nodes: [
      { id: 'g-input', name: 'Input', type: 'trigger' },
      { id: 'g-slack', name: 'Send to Slack', type: 'slack', config: {} },
      { id: 'g-output', name: 'Output', type: 'output' },
    ],
    edges: [
      { id: 'ge1', source: 'g-input', target: 'g-slack' },
      { id: 'ge2', source: 'g-slack', target: 'g-output' },
    ],
  }
  const validated = validateGuestWorkflow(graph)
  assert.ok('error' in validated, 'an integration graph must be refused for guests')
  assert.ok(/slack/i.test(validated.error), `refusal must name the step: ${validated.error}`)
  assert.ok(/log in/i.test(validated.error), `refusal must say login is the way: ${validated.error}`)
})

test('builder-execution (c): POST /api/execute as a guest with an integration step fails fast with a plain message', async () => {
  const graph = {
    name: 'Guest workflow',
    nodes: [
      { id: 'g-input', name: 'Input', type: 'trigger' },
      { id: 'g-slack', name: 'Send to Slack', type: 'slack', config: {} },
      { id: 'g-output', name: 'Output', type: 'output' },
    ],
    edges: [
      { id: 'ge1', source: 'g-input', target: 'g-slack' },
      { id: 'ge2', source: 'g-slack', target: 'g-output' },
    ],
  }
  const res = await executeRoute.POST(
    req('http://localhost:3000/api/execute', {
      headers: { 'x-forwarded-for': '203.0.113.99' },
      body: { workflow: graph, input: 'Hello.' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 400, JSON.stringify(body))
  assert.ok(/slack/i.test(body.error), `guest refusal must name the step: ${body.error}`)
  assert.ok(/log in/i.test(body.error), `guest refusal must say login is the way: ${body.error}`)
  assert.ok(!/not supported/i.test(body.error), `guest refusal must not be a mid-run "not supported": ${body.error}`)
  assert.strictEqual(llmFake.__calls().length, 0, 'a refused guest run must not call the LLM')
  assert.strictEqual(dbFake.__dump('workflow_runs').length, 0, 'refused guest run was recorded')
})
