/**
 * Step-data-access optionals O1–O4 (Lane G).
 *
 * What is covered (all handler-direct / pure, through the phase-3 require
 * hook with the fake DB, fake JWT, fake LLM — no live provider, no real
 * key material anywhere):
 * - O1: draft-vs-deployed comparison — identical graphs are in sync, a
 *   config change diverges, a position-only change does not, a missing
 *   deployed snapshot is "never-deployed" rather than "diverged".
 * - O2: the Helper generate path accepts httpRequest / if / code nodes,
 *   still rejects an unknown type, the system prompt teaches all three
 *   config shapes, and placeholder URLs are stripped on httpRequest too.
 * - O3: save-time fidelity warns when a kept node's config hash changed
 *   across a merge, stays silent when it did not, and skips the check for
 *   nodes captured without a hash (older clients).
 * - O4(a): the agent-level `model` is a real fallback pin on LLM nodes
 *   (a node pin still wins; no model anywhere changes nothing) and is
 *   writable through agent-field validation (bounded, non-empty string).
 * - O4(b): the LLM node's temperature reaches the completion call
 *   (explicit value, default 0.4, clamped to 0–2).
 * - O4(c) + O1 banner (static): the builder's RAG topK input caps at 50,
 *   the LLM panel carries a temperature input, and the builder renders
 *   the draft-vs-deployed banner copy.
 *
 * What is NOT covered here, honestly: clicking the panel or the banner in
 * a browser, and a live provider answering on the agent-level model (the
 * proof phase runs those against a throwaway server with a real key).
 *
 * Lane R repairs (2026-11-24, the 5 defects the live proof delta found on
 * head 7602dd2), each with a regression test below:
 * - O4a-1: PATCH /api/agents/[id] { model } was refused by the `writable`
 *   gate even though 'model' was in the PATCH allowlist — handler-direct
 *   PATCH tests prove the set path now works and validation (not the
 *   guard) rejects a bad model.
 * - O4a-2: the stored agent model was ignored at run time because no
 *   caller ever passed the agent to the executors — runWorkflow-level
 *   tests (item path AND string path) prove the model reaches the
 *   completion call through the route runWorkflow takes. The old
 *   runWorkflowNode-direct O4a tests passed while the live route failed,
 *   because they handed the agent in directly; these tests do NOT do
 *   that — the agent enters only via the seeded agent doc + runWorkflow.
 * - O2-1: the generate prompt taught the legacy-condition `state` shape
 *   for `if`, which the sandboxed if expression language rejects —
 *   prompt-shape tests pin the $json shape, and a negative pin proves
 *   the executor still (intentionally) rejects bare `state`.
 * - O2-2: the generate prompt taught `items[0].text`, which does not
 *   exist (items are {json:{...}}) — prompt-shape tests pin the
 *   items[0].json.input shape, and an end-to-end run proves the taught
 *   snippet upper-cases; the old shape is pinned as still throwing.
 * - O2-3: routeOutputs special-cased only `condition`, so an unlabeled
 *   `if` fanned true items to BOTH successors and ran NOTHING on false
 *   — item-executor tests prove unlabeled if branches exactly one way
 *   each, and the labelled-edge control still branches correctly.
 *
 * Registration (run.cjs — NOT edited by this lane; merge step adds it):
 *   require('./cases/step-optionals.cjs')
 * after the existing `require('./cases/step-triggers-pickers.cjs')` line.
 * Merge step also extends tests/phase3/tsconfig.json `include` with:
 *   ../../src/lib/workflow/generate.ts
 *   ../../src/lib/workflow/saveFidelity.ts
 *   ../../src/lib/workflow/graphHash.ts
 *   ../../src/lib/agents/validation.ts
 * (nodeRunner.ts / runWorkflow.ts are already included.)
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { ObjectId } = require('mongodb')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const { expandCompactWorkflow, GENERATE_SYSTEM_PROMPT, stripPlaceholderApiUrls, validateGeneratedWorkflow } = require('@/lib/workflow/generate')
const { checkSaveFidelity, isFidelityContext } = require('@/lib/workflow/saveFidelity')
const { hashValue, compareDraftToDeployed } = require('@/lib/workflow/graphHash')
const { validateAgentFields } = require('@/lib/agents/validation')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { executeWorkflow } = require('@/lib/workflow/executor')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { itemFromText } = require('@/lib/nodes/items')
const agentById = require('@/app/api/agents/[id]/handler')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const BUILDER_PAGE = path.join(REPO_ROOT, 'src', 'app', 'workflow-builder', 'page.tsx')
const BUILDER_SOURCE = fs.readFileSync(BUILDER_PAGE, 'utf8')

function graphWith(configOverrides) {
  return {
    name: 'G',
    description: '',
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } },
      { id: 'l', name: 'AI step', type: 'llm', description: '', config: configOverrides?.llm ?? { systemPrompt: 'Answer briefly.' }, position: { x: 100, y: 0 } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'l' },
      { id: 'e2', source: 'l', target: 'o' },
    ],
  }
}

// ─── O1: draft vs deployed ──────────────────────────────────────────────

test('O1: identical graphs are in sync', () => {
  assert.strictEqual(compareDraftToDeployed(graphWith(), graphWith()), 'in-sync')
})

test('O1: a config change on a kept node diverges', () => {
  const before = graphWith()
  const after = graphWith({ llm: { systemPrompt: 'Answer at length.' } })
  assert.strictEqual(compareDraftToDeployed(after, before), 'diverged')
})

test('O1: moving a node (position-only) does not diverge', () => {
  const before = graphWith()
  const after = graphWith()
  after.nodes[1].position = { x: 999, y: 999 }
  assert.strictEqual(compareDraftToDeployed(after, before), 'in-sync')
})

test('O1: renaming the agent does not diverge', () => {
  const before = graphWith()
  const after = graphWith()
  after.name = 'Renamed agent'
  assert.strictEqual(compareDraftToDeployed(after, before), 'in-sync')
})

test('O1: no deployed snapshot is never-deployed, not diverged', () => {
  assert.strictEqual(compareDraftToDeployed(graphWith(), null), 'never-deployed')
  assert.strictEqual(compareDraftToDeployed(graphWith(), undefined), 'never-deployed')
})

test('O1: hash is key-order insensitive', () => {
  assert.strictEqual(hashValue({ a: 1, b: 2 }), hashValue({ b: 2, a: 1 }))
  assert.notStrictEqual(hashValue({ a: 1 }), hashValue({ a: 2 }))
})

test('O1: builder renders the divergence banner copy', () => {
  assert.ok(BUILDER_SOURCE.includes('Press Deploy to run this version.'), 'diverged banner copy missing from builder')
  assert.ok(BUILDER_SOURCE.includes('Not deployed yet'), 'never-deployed banner copy missing from builder')
  assert.ok(BUILDER_SOURCE.includes('runnableGraphFingerprint'), 'builder does not fingerprint the deployed snapshot')
})

// ─── O2: Helper emits registry node types ─────────────────────────────

test('O2: generate accepts an httpRequest node on request', () => {
  const expanded = expandCompactWorkflow({
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'h', type: 'httpRequest', config: { url: 'https://api.open-meteo.com/v1/forecast', method: 'GET' } },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Summarise the weather.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'h'], ['h', 'l'], ['l', 'o']],
    },
  })
  assert.ok(!('error' in expanded), `httpRequest rejected: ${JSON.stringify(expanded)}`)
  const node = expanded.workflow.nodes.find((n) => n.id === 'h')
  assert.strictEqual(node.config.url, 'https://api.open-meteo.com/v1/forecast')
  assert.strictEqual(node.config.method, 'GET')
  assert.strictEqual(validateGeneratedWorkflow(expanded.workflow, 'Fetch the weather and summarise it.'), null)
})

test('O2: generate accepts if and code nodes on request', () => {
  const expanded = expandCompactWorkflow({
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'i', type: 'if', config: { expression: '$json.input == "yes"' } },
        { id: 'c', type: 'code', config: { code: 'return items;' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'i'], ['i', 'c'], ['c', 'o']],
    },
  })
  assert.ok(!('error' in expanded), `if/code rejected: ${JSON.stringify(expanded)}`)
  assert.strictEqual(expanded.workflow.nodes.find((n) => n.id === 'i').config.expression, '$json.input == "yes"')
  assert.strictEqual(expanded.workflow.nodes.find((n) => n.id === 'c').config.code, 'return items;')
})

test('O2: generate still rejects an unknown node type', () => {
  const expanded = expandCompactWorkflow({
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'x', type: 'teleport' },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'x'], ['x', 'o']],
    },
  })
  assert.ok('error' in expanded && String(expanded.error).includes('unknown type'), `expected unknown-type error: ${JSON.stringify(expanded)}`)
})

test('O2: generate prompt teaches the three registry config shapes', () => {
  for (const type of ['httpRequest', 'if', 'code']) {
    assert.ok(GENERATE_SYSTEM_PROMPT.includes(type), `prompt never names ${type}`)
  }
  assert.ok(GENERATE_SYSTEM_PROMPT.includes('config.method'), 'prompt never shows the httpRequest method')
  assert.ok(GENERATE_SYSTEM_PROMPT.includes('config.code'), 'prompt never shows the code config')
})

test('O2: placeholder URLs are stripped on httpRequest too', () => {
  const workflow = {
    name: 'G',
    description: '',
    nodes: [
      { id: 'h', name: 'Web call', type: 'httpRequest', description: '', config: { url: 'https://api.example.com/send', method: 'POST' } },
      { id: 'r', name: 'Real', type: 'httpRequest', description: '', config: { url: 'https://api.open-meteo.com/v1/forecast', method: 'GET' } },
    ],
    edges: [],
  }
  const { stripped } = stripPlaceholderApiUrls(workflow)
  assert.strictEqual(workflow.nodes[0].config.url, '')
  assert.strictEqual(workflow.nodes[1].config.url, 'https://api.open-meteo.com/v1/forecast')
  assert.ok(stripped.includes('https://api.example.com/send'), `stripped list missing the placeholder: ${JSON.stringify(stripped)}`)
})

// ─── O3: kept-node config fidelity ─────────────────────────────────────

function fidelityWorkflow(llmConfig) {
  return graphWith({ llm: llmConfig })
}

test('O3: unchanged kept-node config warns about nothing', () => {
  const config = { systemPrompt: 'Answer briefly.' }
  const warning = checkSaveFidelity(fidelityWorkflow(config), {
    prompt: 'Answer the question.',
    preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: hashValue(config) }],
  })
  assert.strictEqual(warning, null, `unexpected warning: ${warning}`)
})

test('O3: a merge that rewrites a kept node config warns', () => {
  const before = { systemPrompt: 'Answer briefly.' }
  const after = { systemPrompt: 'Answer at length, in verse.' }
  const warning = checkSaveFidelity(fidelityWorkflow(after), {
    prompt: 'Answer the question.',
    preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: hashValue(before) }],
  })
  assert.ok(warning && warning.includes('Changed settings on pre-existing steps'), `warning missing the config clause: ${warning}`)
  assert.ok(warning.includes('AI step'), `warning does not name the step: ${warning}`)
})

test('O3: a node captured without a hash skips only the config check', () => {
  const warning = checkSaveFidelity(fidelityWorkflow({ systemPrompt: 'Something else entirely.' }), {
    prompt: 'Answer the question.',
    preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step' }],
  })
  assert.strictEqual(warning, null, `hash-less node should not warn: ${warning}`)
})

test('O3: fidelity context accepts a string configHash and rejects a bad one', () => {
  assert.strictEqual(
    isFidelityContext({ prompt: 'Do it.', preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: 'abcdef01' }] }),
    true,
  )
  assert.strictEqual(
    isFidelityContext({ prompt: 'Do it.', preMergeNodes: [{ id: 'l', type: 'llm', name: 'AI step', configHash: 42 }] }),
    false,
  )
})

// ─── O4(a): agent-level model ──────────────────────────────────────────

test('O4a: agent-field validation accepts a model and bounds it', () => {
  const good = validateAgentFields({ model: 'gemini-3.5-flash-lite' })
  assert.strictEqual(good.ok, true, `model rejected: ${good.errors.join(' ')}`)
  assert.strictEqual(good.fields.model, 'gemini-3.5-flash-lite')
  assert.strictEqual(validateAgentFields({ model: 'x'.repeat(257) }).ok, false)
  assert.strictEqual(validateAgentFields({ model: 42 }).ok, false)
  assert.strictEqual(validateAgentFields({ model: '   ' }).ok, false)
})

function llmNode(config) {
  return { id: 'n-llm', name: 'AI step', type: 'llm', description: '', config }
}

async function runLlm(config, agent) {
  llmFake.__reset()
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflowNode({
    node: llmNode(config),
    agent: agent ?? null,
    userId: 'user-a-id',
    input: 'Hello.',
    originalInput: 'Hello.',
    topK: 3,
  })
  assert.strictEqual(result.ok, true, `llm node failed: ${result.error || result.summary}`)
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 1, `expected one completion call, got ${calls.length}`)
  return calls[0]
}

test('O4a: an agent-level model pins an unpinned LLM node', async () => {
  const call = await runLlm({ systemPrompt: 'Be brief.' }, { name: 'T', model: 'gemini-3.5-flash-lite' })
  assert.strictEqual(call.model, 'gemini-3.5-flash-lite', `agent model did not reach the call: ${JSON.stringify(call)}`)
})

test('O4a: a node pin still wins over the agent-level model', async () => {
  const call = await runLlm({ model: 'other-model' }, { name: 'T', model: 'gemini-3.5-flash-lite' })
  assert.strictEqual(call.model, 'other-model', `node pin lost to agent model: ${JSON.stringify(call)}`)
})

test('O4a: no model anywhere leaves the call unpinned', async () => {
  const call = await runLlm({ systemPrompt: 'Be brief.' }, { name: 'T' })
  assert.strictEqual(call.model, undefined, `unexpected pin: ${JSON.stringify(call)}`)
})

// ─── O4(b): LLM temperature ────────────────────────────────────────────

test('O4b: an explicit temperature reaches the completion call', async () => {
  const call = await runLlm({ temperature: 1.7 }, null)
  assert.strictEqual(call.temperature, 1.7, `temperature did not reach the call: ${JSON.stringify(call)}`)
})

test('O4b: no temperature means the usual 0.4', async () => {
  const call = await runLlm({}, null)
  assert.strictEqual(call.temperature, 0.4, `default temperature wrong: ${JSON.stringify(call)}`)
})

test('O4b: an out-of-range temperature is clamped to 0–2', async () => {
  assert.strictEqual((await runLlm({ temperature: 5 }, null)).temperature, 2)
  assert.strictEqual((await runLlm({ temperature: -1 }, null)).temperature, 0)
})

test('O4b: the builder LLM panel carries a temperature field', () => {
  assert.ok(BUILDER_SOURCE.includes('Temperature'), 'temperature label missing from builder')
  assert.ok(BUILDER_SOURCE.includes('updateSelectedConfig({ temperature:'), 'temperature field does not write config.temperature')
})

// ─── O4(c): RAG topK cap ───────────────────────────────────────────────

test('O4c: the builder RAG panel caps topK at 50, the engine ceiling', () => {
  assert.ok(BUILDER_SOURCE.includes('max={50}'), 'RAG topK input max is not 50')
  assert.ok(BUILDER_SOURCE.includes('Math.min(50, Math.max(1,'), 'RAG topK onChange does not clamp to 50')
  assert.ok(!BUILDER_SOURCE.includes('Math.min(10, Math.max(1, Math.round(Number(e.target.value) || 3)))'), 'old topK cap of 10 still present')
})

// ─── Lane R repairs (live proof delta on 7602dd2) ──────────────────────

async function seedAgentForPatch(model) {
  jwtFake.__setToken('tok-user-a')
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Lane R Agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    ...(model !== undefined ? { model } : {}),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

async function patchAgentModel(agentId, body) {
  const res = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId}`, { method: 'PATCH', body }),
    { params: Promise.resolve({ id: agentId }) },
  )
  return { res, body: await readJson(res) }
}

// O4a-1: PATCH /api/agents/[id] { model } was refused by the `writable`
// gate (400 "These fields cannot be changed here: model.") even though
// 'model' was already in the PATCH allowlist and validation.
test('O4a-1 (Lane R): PATCH sets the agent-level model', async () => {
  const agentId = await seedAgentForPatch()
  const { res, body } = await patchAgentModel(agentId, { model: 'gemini-flash-lite-latest' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.model, 'gemini-flash-lite-latest', `PATCH response lost the model: ${JSON.stringify(body)}`)
  assert.strictEqual(dbFake.__dump('agents')[0].model, 'gemini-flash-lite-latest', 'model was not stored')
})

test('O4a-1 (Lane R): PATCH rejects a bad model by validation, not by the writable guard', async () => {
  const agentId = await seedAgentForPatch()
  const tooLong = await patchAgentModel(agentId, { model: 'x'.repeat(257) })
  assert.strictEqual(tooLong.res.status, 400, JSON.stringify(tooLong.body))
  assert.ok(String(tooLong.body.error).includes('at most 256'), `wrong 400 reason: ${JSON.stringify(tooLong.body)}`)
  const blank = await patchAgentModel(agentId, { model: '   ' })
  assert.strictEqual(blank.res.status, 400, JSON.stringify(blank.body))
  assert.ok(String(blank.body.error).includes('non-empty'), `wrong 400 reason: ${JSON.stringify(blank.body)}`)
  // Neither rejected PATCH stored anything.
  assert.strictEqual(dbFake.__dump('agents')[0].model, undefined)
})

// O4a-2: the stored agent model was ignored at run time — runWorkflow
// never passed the agent to either executor, so runLlmNode's
// agent?.model fallback was always undefined on the live route. These
// tests go through runWorkflow (the route's entry point) with the agent
// entering ONLY via the seeded agent doc — never handed to
// runWorkflowNode directly, which is how the old O4a test passed while
// the live route failed.
function runWorkflowGraph({ registryNode }) {
  const nodes = [
    { id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } },
  ]
  if (registryNode) nodes.push(registryNode)
  nodes.push(
    { id: 'l', name: 'AI step', type: 'llm', description: '', config: { systemPrompt: 'Answer briefly.' }, position: { x: 100, y: 0 } },
    { id: 'o', name: 'Answer', type: 'output', description: '', config: {}, position: { x: 200, y: 0 } },
  )
  const edges = []
  for (let i = 0; i + 1 < nodes.length; i++) {
    edges.push({ id: `e${i + 1}`, source: nodes[i].id, target: nodes[i + 1].id })
  }
  return { name: 'G', description: '', nodes, edges }
}

async function seedAgentForRun({ model, registryNode }) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Lane R Run Agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    ...(model !== undefined ? { model } : {}),
    workflow: runWorkflowGraph({ registryNode }),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

test('O4a-2 (Lane R): runWorkflow item path uses the stored agent model', async () => {
  const agentId = await seedAgentForRun({
    model: 'gemini-flash-lite-latest',
    // A registry node forces the item-executor path, exactly as the
    // live route routes a graph containing one.
    registryNode: { id: 'c', name: 'Pass', type: 'code', description: '', config: { code: 'return items;' }, position: { x: 50, y: 0 } },
  })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  const calls = llmFake.__calls()
  // R1: the always-on critic evaluates the node's output on a run, so
  // the model is called twice — the node's pinned call, then the verdict.
  assert.strictEqual(calls.length, 2, `expected the node call + its critic evaluation, got ${calls.length}`)
  assert.strictEqual(calls[0].model, 'gemini-flash-lite-latest', `stored agent model did not reach the call: ${JSON.stringify(calls[0])}`)
  assert.ok(llmFake.isCriticCall(calls[1]), 'the second call must be the critic evaluation')
})

test('O4a-2 (Lane R): runWorkflow string path uses the stored agent model', async () => {
  const agentId = await seedAgentForRun({ model: 'gemini-flash-lite-latest', registryNode: undefined })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  const calls = llmFake.__calls()
  // R1: the always-on critic evaluates the node's output on a run, so
  // the model is called twice — the node's pinned call, then the verdict.
  assert.strictEqual(calls.length, 2, `expected the node call + its critic evaluation, got ${calls.length}`)
  assert.strictEqual(calls[0].model, 'gemini-flash-lite-latest', `stored agent model did not reach the call: ${JSON.stringify(calls[0])}`)
  assert.ok(llmFake.isCriticCall(calls[1]), 'the second call must be the critic evaluation')
})

test('O4a-2 (Lane R): no agent on the item path leaves the call unpinned (control)', async () => {
  llmFake.__setText('TEST-LLM-ANSWER')
  const graph = runWorkflowGraph({ registryNode: undefined })
  const result = await executeWorkflowItems(graph, [itemFromText('Hello.')], { userId: jwtFake.USER_A_ID })
  assert.strictEqual(result.status, 'success', `run failed: ${JSON.stringify(result.nodeResults)}`)
  const calls = llmFake.__calls()
  // R1: the always-on critic evaluates the node's output on a run, so
  // the model is called twice — the node's call, then the verdict.
  assert.strictEqual(calls.length, 2, `expected the node call + its critic evaluation, got ${calls.length}`)
  assert.strictEqual(calls[0].model, undefined, `unexpected pin without an agent: ${JSON.stringify(calls[0])}`)
  assert.ok(llmFake.isCriticCall(calls[1]), 'the second call must be the critic evaluation')
})

test('O4a-2 (Lane R): executeWorkflow honours an agent passed in options', async () => {
  llmFake.__setText('TEST-LLM-ANSWER')
  const graph = runWorkflowGraph({ registryNode: undefined })
  const result = await executeWorkflow(graph, 'Hello.', jwtFake.USER_A_ID, {
    agent: { _id: 'agent-1', userId: jwtFake.USER_A_ID, name: 'T', model: 'gemini-flash-lite-latest' },
  })
  assert.strictEqual(result.trace.every((step) => step.ok), true, `run failed: ${JSON.stringify(result.trace)}`)
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 1, `expected one completion call, got ${calls.length}`)
  assert.strictEqual(calls[0].model, 'gemini-flash-lite-latest', `agent model did not reach the call: ${JSON.stringify(calls[0])}`)
})

// O2-1: the generate prompt taught the legacy-condition `state` shape for
// `if` ("exactly like a condition node"), but the registry `if` executor
// evaluates through the sandboxed expression engine, which only allows
// $json/$node/$input/$binary/$workflow/$now/$today/$vars/$jmespath/Math
// and the bare helpers — bare `state` is rejected by design (the engine
// allowlist is a security boundary, S1). The prompt side was wrong, not
// the executor: the panel's own `if` description already teaches
// $json ("{{ $json.score }} >= 10").
test('O2-1 (Lane R): generate prompt teaches the $json shape for if, not bare state', () => {
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes("An if node MUST have config.expression '$json.input == \"yes\"'"),
    'prompt does not teach the $json.input if expression',
  )
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('"field":"input","operator":"==","value":"yes"'),
    'prompt does not teach the $json-path structured if form',
  )
  assert.ok(
    !GENERATE_SYSTEM_PROMPT.includes("An if node MUST have config.expression 'state == \"yes\"'"),
    'prompt still teaches the bare-state if expression the executor rejects',
  )
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes("a bare 'state' is NOT allowed in if expressions"),
    'prompt does not warn the model off bare state',
  )
  // The legacy condition sentence is untouched: `state` is a real,
  // documented variable in the condition's own fixed grammar.
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes("A condition node MUST have config.condition {\"field\":\"state\""),
    'condition sentence changed — it must keep teaching the state shape',
  )
})

test('O2-1 (Lane R): the if executor rejects bare state by design (negative pin)', async () => {
  const graph = {
    name: 'G',
    description: '',
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {} },
      { id: 'i', name: 'If', type: 'if', description: '', config: { expression: 'state == "yes"' } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'i' },
      { id: 'e2', source: 'i', target: 'o' },
    ],
  }
  const result = await executeWorkflowItems(graph, [itemFromText('yes')], { userId: jwtFake.USER_A_ID })
  assert.strictEqual(result.status, 'error', 'bare-state if expression must fail, not silently pass')
  const failed = result.nodeResults.find((step) => !step.ok)
  assert.ok(failed && String(failed.error).includes('not allowed in expressions'), `wrong failure: ${JSON.stringify(failed)}`)
})

// O2-2: the generate prompt taught `items[0].text`, but items are
// {json:{...}} — a text input arrives as {json:{input: text}} and there
// is no `.text`, so the generated snippet threw
// "Cannot read properties of undefined (reading 'toUpperCase')".
test('O2-2 (Lane R): generate prompt teaches items[0].json.input for code, never .text', () => {
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('items[0].json.input'),
    'prompt does not teach the items[0].json.input shape',
  )
  // The prompt names items[0].text only to forbid it — the taught shape
  // is the json one above.
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('never items[0].text'),
    'prompt does not warn the model off the items[0].text shape',
  )
})

test('O2-2 (Lane R): the taught code snippet upper-cases; the old shape throws', async () => {
  const graph = (code) => ({
    name: 'G',
    description: '',
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {} },
      { id: 'c', name: 'Shout', type: 'code', description: '', config: { code } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'c' },
      { id: 'e2', source: 'c', target: 'o' },
    ],
  })
  const taught = await executeWorkflowItems(
    graph('items[0].json.input = items[0].json.input.toUpperCase(); return items;'),
    [itemFromText('hello')],
    { userId: jwtFake.USER_A_ID },
  )
  assert.strictEqual(taught.status, 'success', `taught snippet failed: ${JSON.stringify(taught.nodeResults)}`)
  assert.strictEqual(taught.output[0].json.input, 'HELLO', `taught snippet did not upper-case: ${JSON.stringify(taught.output)}`)
  const old = await executeWorkflowItems(
    graph('items[0].text = items[0].text.toUpperCase(); return items;'),
    [itemFromText('hello')],
    { userId: jwtFake.USER_A_ID },
  )
  assert.strictEqual(old.status, 'error', 'the old items[0].text shape must still fail, not silently pass')
  const failed = old.nodeResults.find((step) => !step.ok)
  assert.ok(failed && String(failed.error).includes('toUpperCase'), `wrong failure: ${JSON.stringify(failed)}`)
})

// O2-3: routeOutputs special-cased only `condition`, so a registry `if`
// fell through to generic label routing: every unlabeled edge took
// outputs[0] ('true'), so true fanned out to BOTH successors and false
// ran NOTHING. The fix treats `if` like `condition` — the shared
// chooseBranchEdge rule (first unlabeled edge true, last false).
function ifGraph(edgeLabels) {
  return {
    name: 'G',
    description: '',
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {} },
      { id: 'i', name: 'If', type: 'if', description: '', config: { expression: '$json.input == "yes"' } },
      { id: 'y', name: 'Yes', type: 'code', description: '', config: { code: 'items[0].json.input = "YES-BRANCH"; return items;' } },
      { id: 'n', name: 'No', type: 'code', description: '', config: { code: 'items[0].json.input = "NO-BRANCH"; return items;' } },
      { id: 'o', name: 'Answer', type: 'output', description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'i' },
      { id: 'e2', source: 'i', target: 'y', ...(edgeLabels ? { label: edgeLabels[0] } : {}) },
      { id: 'e3', source: 'i', target: 'n', ...(edgeLabels ? { label: edgeLabels[1] } : {}) },
      { id: 'e4', source: 'y', target: 'o' },
      { id: 'e5', source: 'n', target: 'o' },
    ],
  }
}

function branchOutput(result) {
  return result.output.length > 0 ? result.output[0].json.input : ''
}

function ranNodeNames(result) {
  return result.nodeResults.map((step) => step.name)
}

test('O2-3 (Lane R): unlabeled if takes exactly the true branch on true', async () => {
  const result = await executeWorkflowItems(ifGraph(null), [itemFromText('yes')], { userId: jwtFake.USER_A_ID })
  assert.strictEqual(result.status, 'success', `run failed: ${JSON.stringify(result.nodeResults)}`)
  assert.strictEqual(branchOutput(result), 'YES-BRANCH', `wrong branch output: ${JSON.stringify(result.output)}`)
  assert.ok(ranNodeNames(result).includes('Yes'), 'true branch did not run')
  assert.ok(!ranNodeNames(result).includes('No'), 'false branch ran on a true verdict')
})

test('O2-3 (Lane R): unlabeled if takes exactly the false branch on false', async () => {
  const result = await executeWorkflowItems(ifGraph(null), [itemFromText('no')], { userId: jwtFake.USER_A_ID })
  assert.strictEqual(result.status, 'success', `run failed: ${JSON.stringify(result.nodeResults)}`)
  assert.strictEqual(branchOutput(result), 'NO-BRANCH', `wrong branch output: ${JSON.stringify(result.output)}`)
  assert.ok(ranNodeNames(result).includes('No'), 'false branch did not run')
  assert.ok(!ranNodeNames(result).includes('Yes'), 'true branch ran on a false verdict')
})

test('O2-3 (Lane R): labelled if edges still branch correctly (control)', async () => {
  const yesRun = await executeWorkflowItems(ifGraph(['true', 'false']), [itemFromText('yes')], { userId: jwtFake.USER_A_ID })
  assert.strictEqual(branchOutput(yesRun), 'YES-BRANCH', `labelled true run wrong: ${JSON.stringify(yesRun.output)}`)
  assert.ok(!ranNodeNames(yesRun).includes('No'), 'labelled false branch ran on a true verdict')
  const noRun = await executeWorkflowItems(ifGraph(['true', 'false']), [itemFromText('no')], { userId: jwtFake.USER_A_ID })
  assert.strictEqual(branchOutput(noRun), 'NO-BRANCH', `labelled false run wrong: ${JSON.stringify(noRun.output)}`)
  assert.ok(!ranNodeNames(noRun).includes('Yes'), 'labelled true branch ran on a false verdict')
})

// The fingerprint helper the banner and the O3 check share is covered by
// the O1 tests above; the deployedAt display needs no assertion beyond
// the banner copy (a date renders in the browser, not in this harness).
