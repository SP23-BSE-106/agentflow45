/**
 * Round 10 live-bug regressions (2026-12-17, Alkaram two-agent test).
 *
 * Three bugs caught live in Zohaib's signed-in browser:
 * 1. Nested/ask execution died on a dead OpenRouter key while the same
 *    agent answered standalone — helper turns resolved STRICT keys
 *    (agent's provider only, no sweep of the owner's other saved
 *    Settings keys). Fix: every run resolves agent key first, then
 *    the owner's other saved keys; dead key named in warnings.
 * 2. The AI named an agent "By This Workflow Agent (5)" — a
 *    workflow-derived/generic design name was saved unchecked.
 * 3. A Route false-branch into "Answer From Documents" created a join
 *    that stuck Consult/Combine/Return — a join parent on the untaken
 *    branch never accounted at the barrier.
 *
 * Standalone like ffu-failover.cjs (real llm module + stubbed fetch),
 * wired into package.json test:phase3 after ffu-failover.
 */
'use strict'

const path = require('node:path')
const Module = require('node:module')

process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'
for (const name of [
  'OPENROUTER_API_KEY', 'NVIDIA_API_KEY', 'HF_TOKEN', 'MOONSHOT_API_KEY',
  'KIMI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY',
  'GROQ_API_KEY', 'ANTHROPIC_API_KEY', 'COHERE_API_KEY',
]) {
  delete process.env[name]
}

require('../hooks.cjs')

const OUT_ROOT = path.join(__dirname, '..', 'out', 'src')
const REAL_LLM_PATH = path.join(OUT_ROOT, 'lib', 'llm.js')
const prevLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === '@/lib/llm') {
    return prevLoad.call(this, REAL_LLM_PATH, parent, isMain)
  }
  return prevLoad.apply(this, arguments)
}

const { test, run, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const { encrypt } = require('@/lib/crypto')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromJson } = require('@/lib/nodes/items')
const { isGenericAgentName, deriveName } = require('@/lib/workflow/persona')
const { agentNameFromPrompt } = require('@/lib/agentName')
const { designPersona } = require('@/lib/workflow/generate')

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const OPENROUTER_DEAD = 'test-openrouter-dead-6666'
const GOOGLE_GOOD = 'test-google-good-1111'

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function stubFetch() {
  const calls = []
  global.fetch = async (url, init) => {
    const auth = init?.headers?.Authorization || init?.headers?.['x-api-key'] || ''
    const key = String(auth).replace(/^Bearer\s+/, '')
    calls.push({ url: String(url), key })
    if (key === OPENROUTER_DEAD) {
      return jsonResponse(402, { error: { message: 'Insufficient credits.' } })
    }
    if (key === GOOGLE_GOOD) {
      return jsonResponse(200, {
        choices: [{ message: { content: 'Meadow Print Lawn is available in three colours.' } }],
      })
    }
    throw new Error(`fetch stub: unexpected key ending ${key.slice(-4)}`)
  }
  return calls
}

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}
function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

async function seedStoredKey(provider, key) {
  await dbFake.__db.collection('api_keys').insertOne({
    userId: USER, provider, encryptedKey: encrypt(key),
    keyPrefix: key.slice(-4), createdAt: new Date(),
  })
}

async function seedAgent(name, workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId, userId: USER, name, prompt: `You are ${name}.`,
    status: 'draft', workflow, llmProvider: 'openrouter',
    createdAt: new Date(), updatedAt: new Date(), ...extra,
  })
  return agentId.toHexString()
}

test('round10: nested ask fails over dead OpenRouter to saved Google key, dead key named', async () => {
  const calls = stubFetch()
  await seedStoredKey('openrouter', OPENROUTER_DEAD)
  await seedStoredKey('google', GOOGLE_GOOD)
  const productId = await seedAgent('Alkaram Product Knowledge Agent', {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Extract Product Facts', 'llm', { systemPrompt: 'Answer from the catalogue.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  })
  const careId = await seedAgent('Alkaram Shopping Customer Care Agent', {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Consult Product Agent', 'executeWorkflow', { workflowId: productId }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  })

  // Standalone contrast: the product agent answers on its own.
  const standalone = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: productId,
    input: 'What colours does Meadow Print Lawn come in?',
  })
  assert.strictEqual(standalone.ok, true, `standalone must answer: ${standalone.error || ''}`)

  // The live failure: the combined (nested) run died at Consult.
  const combined = await runWorkflow({
    db: dbFake.__db, userId: USER, agentId: careId,
    input: 'What colours does Meadow Print Lawn come in?',
  })
  assert.strictEqual(combined.ok, true, `combined must answer after failover: ${combined.error || ''}`)
  assert.ok(
    combined.output.includes('Meadow Print Lawn'),
    `combined answer must carry the product facts, got: ${combined.output}`,
  )
  assert.ok(calls.some((c) => c.key === OPENROUTER_DEAD), 'dead OpenRouter key must be tried first')
  assert.ok(calls.some((c) => c.key === GOOGLE_GOOD), 'saved Google key must answer after failover')
  const named = JSON.stringify(combined.warnings ?? []) + JSON.stringify(combined.steps ?? [])
  assert.ok(/openrouter/i.test(named), 'the dead OpenRouter key must be named, not silent')
  assert.ok(!named.includes(OPENROUTER_DEAD), 'full dead key must never leak')
  assert.ok(!named.includes(GOOGLE_GOOD), 'full working key must never leak')
})

test('round10: workflow-derived/generic names are rejected, proper name derived', () => {
  assert.strictEqual(isGenericAgentName('By This Workflow Agent'), true)
  assert.strictEqual(isGenericAgentName('By This Workflow Agent (5)'), true)
  assert.strictEqual(isGenericAgentName('Workflow Automation Agent'), true)
  assert.strictEqual(isGenericAgentName('Generated Agent'), true)
  assert.strictEqual(isGenericAgentName('Alkaram Shopping Customer Care Agent'), false)
  assert.strictEqual(isGenericAgentName('Billing Agent'), false)

  const prompt =
    'Make an agent for Alkaram shopping customer care. It answers by this workflow: ' +
    'check the help guide first, then consult the product agent.'
  const derived = agentNameFromPrompt(prompt, 'New Agent')
  assert.ok(!/workflow/i.test(derived), `derived name must not say workflow: ${derived}`)
  assert.ok(!isGenericAgentName(derived), `derived name must be proper: ${derived}`)
  assert.ok(!/workflow/i.test(deriveName('workflow automation for shop refunds')))

  const { persona, repairedFields } = designPersona(
    {
      name: 'By This Workflow Agent',
      role: 'custom',
      greeting: 'Hello, I am By This Workflow Agent.',
      tone: 'friendly',
      systemPrompt: 'You help Alkaram shoppers.',
    },
    prompt,
  )
  assert.ok(!/workflow/i.test(persona.name), `design name must be repaired: ${persona.name}`)
  assert.ok(!isGenericAgentName(persona.name), `repaired name must be proper: ${persona.name}`)
  assert.ok(repairedFields.includes('name'), 'name repair must be reported')
  assert.ok(!persona.greeting.includes('By This Workflow Agent'), 'greeting must not keep the bad name')
})

function joinGraph() {
  // Live shape: Route -true-> Consult; Route -false-> Answer -> Consult
  // (join at Consult) -> Combine -> Return.
  return {
    nodes: [
      node('t', 'Start', 'manualTrigger'),
      node('r', 'Route', 'if', { expression: '{{ $json.score }} >= 10' }),
      node('a', 'Answer From Documents', 'llm', { systemPrompt: 'Answer from documents.' }),
      node('c', 'Consult Product Agent', 'llm', { systemPrompt: 'Consult and answer.' }),
      node('m', 'Combine Answers', 'llm', { systemPrompt: 'Combine into one answer.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [
      edge('e1', 't', 'r'),
      edge('e2', 'r', 'c', 'true'),
      edge('e3', 'r', 'a', 'false'),
      edge('e4', 'a', 'c'),
      edge('e5', 'c', 'm'),
      edge('e6', 'm', 'o'),
    ],
  }
}

const JOIN_KEYS = [{ provider: 'google', key: GOOGLE_GOOD, source: 'stored' }]

test('round10: join completes on the false branch (untaken parent accounted)', async () => {
  stubFetch()
  const result = await executeWorkflowItems(joinGraph(), [itemFromJson({ score: 3, input: 'hi' })], {
    userId: USER, agentKeys: JOIN_KEYS, deadKeys: new Set(),
  })
  assert.strictEqual(result.status, 'success', `false-branch join must complete: ${JSON.stringify(result.nodeResults.map((n) => [n.name, n.ok, n.error]))}`)
  const ran = result.nodeResults.filter((n) => n.ok).map((n) => n.name)
  for (const name of ['Answer From Documents', 'Consult Product Agent', 'Combine Answers', 'Return Answer']) {
    assert.ok(ran.includes(name), `${name} must run on the false branch, ran: ${ran.join(', ')}`)
  }
  assert.ok(!JSON.stringify(result.nodeResults).includes('stuck'), 'no stuck-join error')
})

test('round10: join completes on the true branch (skipped branch settled)', async () => {
  stubFetch()
  const result = await executeWorkflowItems(joinGraph(), [itemFromJson({ score: 12, input: 'hi' })], {
    userId: USER, agentKeys: JOIN_KEYS, deadKeys: new Set(),
  })
  assert.strictEqual(result.status, 'success', `true-branch join must complete: ${JSON.stringify(result.nodeResults.map((n) => [n.name, n.ok, n.error]))}`)
  const ran = result.nodeResults.filter((n) => n.ok).map((n) => n.name)
  for (const name of ['Consult Product Agent', 'Combine Answers', 'Return Answer']) {
    assert.ok(ran.includes(name), `${name} must run on the true branch, ran: ${ran.join(', ')}`)
  }
  assert.ok(!ran.includes('Answer From Documents'), 'false-branch node must not run on true')
})

if (require.main === module) {
  run()
}
