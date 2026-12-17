/**
 * Step keys tests (Lane A, step-data-access contract M2–M5, M15, M16).
 *
 * Handler-direct, through the phase-3 require hook (fake DB, fake JWT,
 * fake LLM). Key material below is all placeholder test fixtures — no
 * real key ever appears here, and every assertion that touches a response
 * or a stored row also asserts the full fixture value never leaks out.
 *
 * What is covered:
 * - M5: signed-in POST /api/execute accepts body.agentKey and the run
 *   answers on it; a malformed agentKey is a 400, never a silent
 *   fall back to shared providers.
 * - M16: an agent with no llmProvider runs on the first stored key in
 *   preset order; a stored Custom key (baseUrl + model saved) is tried
 *   by loadFirstStoredAgentKey, while a Custom row without a baseUrl is
 *   skipped as unusable.
 * - M4 (route level): a node pinning gemini-3.1-flash-lite — a registry
 *   model that is no env endpoint's default — answers on the stored
 *   Google key. The real chatCompletion pin filter itself is proven by
 *   the standalone script (lane-a-m4-check.cjs), because the phase-3
 *   LLM fake replaces the whole llm module.
 * - M15: runAskNode answers on the TEAMMATE's own key chain (connected-
 *   agents strictness: the asker's run key is never forwarded; only an
 *   explicit caller BYOK key, source 'caller', overrides), and a
 *   stored-key-only run with an Ask step answers at the Ask step.
 * - M2/M3 (static): the builder's LLM panel reuses ProviderKeyField,
 *   stores a provider reference (llmProvider) and a model, lists no
 *   non-registry model id, and stores no key material in the step config.
 *   Signed-in runs use the Settings key; guests can use browser BYOK.
 *
 * What is NOT covered here, honestly: clicking the panel in a browser,
 * and the live provider answers (the proof phase runs those against a
 * throwaway server with a real key). No HTTP test can observe either,
 * so that behaviour is NOT_TESTED at this level.
 */
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { encrypt } = require('@/lib/crypto')

const executeRoute = require('@/app/api/execute/handler')
const nodeRunner = require('@/lib/workflow/nodeRunner')
const storedProviderKey = require('@/lib/storedProviderKey')
const { LLM_PROVIDERS } = require('@/lib/llmProviders')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const BUILDER_PAGE = path.join(REPO_ROOT, 'src', 'app', 'workflow-builder', 'page.tsx')

/** Seed one stored api_keys row for user A (encrypted, like POST /api/keys). */
async function seedStoredKey(provider, fields) {
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider,
    encryptedKey: encrypt(fields.key),
    keyPrefix: fields.key.slice(-4),
    ...(fields.model ? { model: fields.model } : {}),
    ...(fields.baseUrl ? { baseUrl: fields.baseUrl } : {}),
    createdAt: new Date(),
  })
}

/** Seed an agent doc for user A and return its id. */
async function seedAgent(fields) {
  const agentId = new ObjectId()
  // One-click deployment (Lane A, D5): a personal API key is an
  // OUTSIDE call, so it may only run a LIVE agent. These keys stand for
  // a signed-in caller only by harness convention ("as builder.cjs
  // does"), so an agent seeded with a workflow is seeded LIVE — status
  // active with the seeded graph as its deployed snapshot — and every
  // assertion below (key resolution, ask-key forwarding) is unchanged.
  const live = Boolean(fields.workflow)
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: fields.name || 'Step keys agent',
    ...(fields.workflow ? { workflow: fields.workflow } : {}),
    ...(live ? { deployedWorkflow: fields.workflow } : {}),
    ...(fields.llmProvider ? { llmProvider: fields.llmProvider } : {}),
    ...(fields.userApiKey ? { userApiKey: fields.userApiKey } : {}),
    ...(fields.model ? { model: fields.model } : {}),
    status: live ? 'active' : 'draft',
    createdAt: new Date(),
  })
  return agentId
}

/** Signed-in POST /api/execute via a personal API key (as builder.cjs does). */
async function signedInExecute(body) {
  const rawKey = 'test-api-key-phase3-step-keys'
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex')
  await dbFake.__db.collection('personal_api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    keyHash,
    name: 'test key',
    createdAt: new Date(),
  })
  const res = await executeRoute.POST(
    req('http://localhost:3000/api/execute', {
      headers: {
        Authorization: `Bearer ${rawKey}`,
        'x-forwarded-for': '203.0.113.7',
      },
      body,
    }),
  )
  return { res, body: await readJson(res) }
}

function llmGraph(llmConfig) {
  return {
    nodes: [
      { id: 'n-input', name: 'Input', type: 'trigger', description: 'entry point' },
      { id: 'n-llm', name: 'LLM', type: 'llm', description: 'answer', config: llmConfig || { systemPrompt: 'Answer briefly.' } },
      { id: 'n-output', name: 'Output', type: 'output', description: 'return' },
    ],
    edges: [
      { id: 'e1', source: 'n-input', target: 'n-llm' },
      { id: 'e2', source: 'n-llm', target: 'n-output' },
    ],
  }
}

test('step-keys M5: signed-in POST /api/execute accepts body.agentKey and runs on it', async () => {
  const agentId = await seedAgent({ workflow: llmGraph() })
  const { res, body } = await signedInExecute({
    agentId: String(agentId),
    input: 'Hello, browser key run.',
    agentKey: { provider: 'google', key: 'test-browser-key-1111', model: 'gemini-3.5-flash-lite' },
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  assert.ok(body.output.includes('TEST-LLM-ANSWER'), `run did not answer: ${JSON.stringify(body.output)}`)
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'LLM was never called')
  const last = calls[calls.length - 1]
  assert.strictEqual(last.agentKey.provider, 'google', 'the run did not use the browser key provider')
  assert.strictEqual(last.agentKey.key, 'test-browser-key-1111', 'the run did not use the browser key')
  // The key value never appears in the response.
  assert.ok(!JSON.stringify(body).includes('test-browser-key-1111'), 'browser key leaked into the execute response')
})

test('step-keys M5: signed-in POST /api/execute rejects a malformed body.agentKey with 400', async () => {
  const agentId = await seedAgent({ workflow: llmGraph() })
  const { res, body } = await signedInExecute({
    agentId: String(agentId),
    input: 'Hello.',
    agentKey: { provider: 'google' },
  })
  assert.strictEqual(res.status, 400, `malformed agentKey must be 400, got ${res.status}: ${JSON.stringify(body)}`)
  assert.strictEqual(llmFake.__calls().length, 0, 'a malformed key must never reach the model')
})

test('step-keys M16: an agent with no llmProvider runs on the first stored key in preset order', async () => {
  await seedStoredKey('openai', { key: 'sk-test-openai-2222', model: 'gpt-4o-mini' })
  await seedStoredKey('groq', { key: 'gsk-test-groq-3333', model: 'llama-3.3-70b-versatile' })
  const agentId = await seedAgent({ workflow: llmGraph() })
  const { res, body } = await signedInExecute({ agentId: String(agentId), input: 'Hello, stored keys.' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'LLM was never called')
  const last = calls[calls.length - 1]
  // Preset order puts openai before groq, so the OpenAI stored key wins.
  assert.strictEqual(last.agentKey.provider, 'openai', 'the run did not use the first stored key')
  assert.strictEqual(last.agentKey.key, 'sk-test-openai-2222', 'the run did not use the stored OpenAI key')
  assert.ok(!JSON.stringify(body).includes('sk-test-openai-2222'), 'stored key leaked into the execute response')
  assert.ok(!JSON.stringify(body).includes('gsk-test-groq-3333'), 'unselected stored key leaked into the execute response')
})

test('step-keys M16: loadFirstStoredAgentKey tries a stored Custom key with baseUrl and model', async () => {
  await seedStoredKey('custom', {
    key: 'test-custom-key-4444',
    baseUrl: 'https://custom.test/v1',
    model: 'custom-model-1',
  })
  const first = await storedProviderKey.loadFirstStoredAgentKey(jwtFake.USER_A_ID)
  assert.ok(first, 'no stored key was returned')
  assert.strictEqual(first.provider, 'custom', 'the stored Custom key was not tried')
  assert.strictEqual(first.key, 'test-custom-key-4444', 'the stored Custom key value is wrong')
  assert.strictEqual(first.baseUrl, 'https://custom.test/v1', 'the stored Custom baseUrl did not ride along')
  assert.strictEqual(first.model, 'custom-model-1', 'the stored Custom model did not ride along')
})

test('step-keys M16: loadFirstStoredAgentKey skips a Custom row with no baseUrl', async () => {
  await seedStoredKey('custom', { key: 'test-custom-key-5555' })
  await seedStoredKey('openai', { key: 'sk-test-openai-6666', model: 'gpt-4o-mini' })
  const first = await storedProviderKey.loadFirstStoredAgentKey(jwtFake.USER_A_ID)
  assert.ok(first, 'no stored key was returned')
  assert.strictEqual(first.provider, 'openai', 'an unusable Custom row (no baseUrl) must be skipped, not returned')
})

test('step-keys M4: a node pinning gemini-3.1-flash-lite answers on the stored Google key', async () => {
  // gemini-3.1-flash-lite is a registry model but no env endpoint's
  // default — before the M4 fix the chain failed this pin before the
  // stored key was ever tried ("Model … is not configured").
  await seedStoredKey('google', { key: 'test-fixture-key-1', model: 'gemini-3.1-flash-lite' })
  const agentId = await seedAgent({
    llmProvider: 'google',
    workflow: llmGraph({ systemPrompt: 'Answer briefly.', model: 'gemini-3.1-flash-lite' }),
  })
  const { res, body } = await signedInExecute({ agentId: String(agentId), input: 'Hello, pinned model.' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'LLM was never called')
  // R1: the always-on critic evaluates the node's output, so the LAST
  // call is the critic's — the pinned-model call is the node's own
  // (first non-critic) call.
  const last = calls.find((c) => !llmFake.isCriticCall(c))
  assert.ok(last, 'no node call found among the LLM calls')
  assert.strictEqual(last.agentKey.provider, 'google', 'the pinned-model run did not use the stored Google key')
  assert.strictEqual(last.model, 'gemini-3.1-flash-lite', 'the pinned model did not reach the call')
  assert.ok(!JSON.stringify(body).includes('test-fixture-key-1'), 'stored key leaked into the execute response')
})

test('step-keys M2: a step naming a different provider from the agent key runs on its stored key', async () => {
  // Agent key is OpenRouter; the step names Google. The step must answer
  // on the stored Google key, not fail on the agent's provider.
  await seedStoredKey('google', { key: 'test-fixture-key-2', model: 'gemini-3.5-flash-lite' })
  const agentId = await seedAgent({
    llmProvider: 'openrouter',
    userApiKey: encrypt('sk-test-openrouter-9999'),
    workflow: llmGraph({
      systemPrompt: 'Answer briefly.',
      model: 'gemini-3.5-flash-lite',
      llmProvider: 'google',
    }),
  })
  const { res, body } = await signedInExecute({ agentId: String(agentId), input: 'Hello, other provider.' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'LLM was never called')
  // R1: the always-on critic evaluates the node's output, so the LAST
  // call is the critic's — the step's own call is the first non-critic one.
  const last = calls.find((c) => !llmFake.isCriticCall(c))
  assert.ok(last, 'no node call found among the LLM calls')
  assert.strictEqual(last.agentKey.provider, 'google', 'the step did not run on its own provider stored key')
  assert.strictEqual(last.agentKey.key, 'test-fixture-key-2', 'the step did not use the stored Google key')
  assert.ok(!JSON.stringify(body).includes('test-fixture-key-2'), 'stored key leaked into the execute response')
  assert.ok(!JSON.stringify(body).includes('sk-test-openrouter-9999'), 'agent key leaked into the execute response')
})

test('step-keys: a saved Settings key takes precedence over the agent key for the same step provider', async () => {
  await seedStoredKey('openrouter', { key: 'sk-test-settings-openrouter-5555', model: 'openai/gpt-4o' })
  const agentId = await seedAgent({
    llmProvider: 'openrouter',
    userApiKey: encrypt('sk-test-agent-openrouter-9999'),
    workflow: llmGraph({
      systemPrompt: 'Answer briefly.',
      model: 'openai/gpt-4o',
      llmProvider: 'openrouter',
    }),
  })
  const { res, body } = await signedInExecute({ agentId: String(agentId), input: 'Use saved settings.' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  const call = llmFake.__calls().find((entry) => !llmFake.isCriticCall(entry))
  assert.ok(call, 'no node call was recorded')
  assert.strictEqual(call.agentKey.key, 'sk-test-settings-openrouter-5555', 'the node did not use the Settings key')
  assert.ok(!JSON.stringify(body).includes('sk-test-settings-openrouter-5555'), 'Settings key leaked into the response')
})

test('step-keys: Classify Intent uses the agent provider key saved in Settings', async () => {
  await seedStoredKey('openrouter', { key: 'sk-test-classifier-settings-5555', model: 'openai/gpt-4o' })
  llmFake.__setText('CATEGORY: refunds\nKB_NEEDED: no\nQUERY: refund policy')
  const agentId = await seedAgent({
    llmProvider: 'openrouter',
    userApiKey: encrypt('sk-test-classifier-agent-9999'),
    workflow: llmGraph({ role: 'classify' }),
  })
  const { res, body } = await signedInExecute({ agentId: String(agentId), input: 'How do refunds work?' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  const call = llmFake.__calls().find((entry) => !llmFake.isCriticCall(entry))
  assert.ok(call, 'Classify Intent did not call an LLM')
  assert.strictEqual(call.agentKey.key, 'sk-test-classifier-settings-5555', 'Classify Intent did not use the saved Settings key')
  assert.ok(!JSON.stringify(body).includes('sk-test-classifier-settings-5555'), 'Settings key leaked into the response')
})

test('step-keys M15: ask step answers on the connected agent own key, never the asker run key', async () => {
  // Connected-agents strictness replaced the old M15 forwarding: the
  // teammate answers on ITS OWN chain (agent-saved > stored for its
  // provider). The asker's run key (here a stored-source Google key)
  // must not be substituted behind the teammate's back; only an
  // explicit caller BYOK key (source 'caller') overrides — proven by
  // the second ask below.
  const askerId = new ObjectId()
  const teammateId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: askerId,
    userId: jwtFake.USER_A_ID,
    name: 'Asker',
    createdAt: new Date(),
  })
  await dbFake.__db.collection('agents').insertOne({
    _id: teammateId,
    userId: jwtFake.USER_A_ID,
    name: 'Teammate',
    llmProvider: 'openai',
    userApiKey: encrypt('<redacted>'),
    model: 'gpt-4o-mini',
    createdAt: new Date(),
  })
  const askNode = { id: 'n-ask', name: 'Ask', type: 'ask', config: { to: 'Teammate', text: 'What is the plan?' } }
  const result = await nodeRunner.runWorkflowNode({
    node: askNode,
    userId: jwtFake.USER_A_ID,
    input: 'What is the plan?',
    originalInput: 'What is the plan?',
    workflowRunId: 'run-test-ask-1',
    fromAgentId: String(askerId),
    agentKey: { provider: 'google', key: 'test-ask-key-1212', model: 'gemini-3.5-flash-lite', source: 'stored' },
  })
  assert.strictEqual(result.ok, true, `ask node failed: ${result.error || result.summary}`)
  assert.strictEqual(result.state, 'TEST-LLM-ANSWER', 'ask node did not return the teammate reply')
  const calls = llmFake.__calls().filter((c) => !llmFake.isCriticCall(c))
  assert.ok(calls.length >= 1, 'the teammate call never reached the model')
  const last = calls[calls.length - 1]
  assert.strictEqual(last.agentKey.provider, 'openai', 'the teammate call must run on the teammate own provider, not the asker run key')
  assert.strictEqual(last.agentKey.key, '<redacted>', 'the teammate call must use the teammate saved key')
  // An explicit caller BYOK key is the one override that still wins.
  const callerResult = await nodeRunner.runWorkflowNode({
    node: askNode,
    userId: jwtFake.USER_A_ID,
    input: 'What is the plan?',
    originalInput: 'What is the plan?',
    workflowRunId: 'run-test-ask-1',
    fromAgentId: String(askerId),
    agentKey: { provider: 'google', key: 'test-ask-key-1212', model: 'gemini-3.5-flash-lite', source: 'caller' },
  })
  assert.strictEqual(callerResult.ok, true, `caller ask node failed: ${callerResult.error || callerResult.summary}`)
  const callerCalls = llmFake.__calls().filter((c) => !llmFake.isCriticCall(c))
  const callerLast = callerCalls[callerCalls.length - 1]
  assert.strictEqual(callerLast.agentKey.provider, 'google', 'an explicit caller key must override the teammate chain')
  assert.strictEqual(callerLast.agentKey.key, 'test-ask-key-1212', 'the explicit caller key value is wrong')
  // The asked agent's runs are recorded as child run rows, and no key
  // material is in them.
  const childRows = dbFake.__dump('workflow_runs').filter((r) => String(r.agentId) === String(teammateId))
  assert.strictEqual(childRows.length, 2, `expected two asked-agent run rows, got ${childRows.length}`)
  assert.ok(!JSON.stringify(childRows).includes('test-ask-key-1212'), 'run key leaked into the recorded runs')
})

test('step-keys M15: a stored-key-only run answers at the Ask step', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-3', model: 'gemini-3.5-flash-lite' })
  await dbFake.__db.collection('agents').insertOne({
    _id: new ObjectId(),
    userId: jwtFake.USER_A_ID,
    name: 'Teammate',
    createdAt: new Date(),
  })
  // Any registry node in the graph routes the run through the item
  // executor, which owns the run id an Ask step needs to record its
  // conversation; the string executor has no run id.
  const graph = {
    nodes: [
      { id: 'n-trigger', name: 'Input', type: 'trigger', description: 'entry point' },
      { id: 'n-batch', name: 'Batch', type: 'splitInBatches', description: 'batch', config: { batchSize: 10 } },
      { id: 'n-ask', name: 'Ask', type: 'ask', description: 'ask', config: { to: 'Teammate', text: 'What is the plan?' } },
      { id: 'n-output', name: 'Output', type: 'output', description: 'return' },
    ],
    edges: [
      { id: 'e1', source: 'n-trigger', target: 'n-batch' },
      { id: 'e2', source: 'n-batch', target: 'n-ask' },
      { id: 'e3', source: 'n-ask', target: 'n-output' },
    ],
  }
  const agentId = await seedAgent({ workflow: graph })
  const { res, body } = await signedInExecute({ agentId: String(agentId), input: 'Hello, team run.' })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.executed, true)
  assert.ok(body.output.includes('TEST-LLM-ANSWER'), `Ask step did not answer: ${JSON.stringify(body.output)}`)
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'the teammate call never reached the model')
  const last = calls[calls.length - 1]
  assert.strictEqual(last.agentKey.provider, 'google', 'the Ask step did not run on the stored key')
  assert.ok(!JSON.stringify(body).includes('test-fixture-key-3'), 'stored key leaked into the execute response')
})

test('step-keys M2/M3: the LLM panel reuses ProviderKeyField and stores no key material', async () => {
  const page = fs.readFileSync(BUILDER_PAGE, 'utf8')
  assert.ok(
    page.includes('import { ProviderKeyField } from "@/components/byok/ProviderKeyField"'),
    'the builder does not import the shared ProviderKeyField',
  )
  const llmStart = page.indexOf('{selectedNode.data.type === "LLM Node" && (')
  const ragStart = page.indexOf('{selectedNode.data.type === "RAG Node" && (')
  assert.ok(llmStart !== -1 && ragStart > llmStart, 'the LLM panel block was not found')
  const llmPanel = page.slice(llmStart, ragStart)
  assert.ok(llmPanel.includes('<ProviderKeyField'), 'the LLM panel does not render ProviderKeyField')
  assert.ok(llmPanel.includes('useAccountKey={Boolean(agentId)}'), 'signed-in steps still request an API key')
  assert.ok(llmPanel.includes('llmProvider'), 'the LLM panel stores no provider reference (config.llmProvider)')
  assert.ok(!llmPanel.includes('moonshotai/Kimi-K3'), 'the LLM panel still hardcodes a provider model instead of using the registry')
  assert.ok(!llmPanel.includes('GPT-4o — OpenRouter'), 'the LLM panel still has the old hard-coded 4-model select')
  // No key material is written into the step config: guest BYOK stays
  // in browser session storage, and signed-in keys stay on the server.
  assert.ok(!/updateSelectedConfig\(\{\s*[^}]*\b(apiKey|key)\b/.test(llmPanel), 'the LLM panel writes a key into the step config')
  assert.ok(llmPanel.includes('loadByokKey'), 'the LLM panel does not read the browser BYOK key')
  assert.ok(llmPanel.includes('saveByokKey'), 'the LLM panel does not save the step key to the browser BYOK store')
  // The model picker is the registry list (ProviderKeyField reads it),
  // which carries every preset's models and no non-registry ids.
  const allModels = LLM_PROVIDERS.flatMap((p) => p.models)
  assert.ok(allModels.includes('gemini-3.5-flash-lite'), 'the registry list has no Google lite model')
  assert.ok(allModels.includes('gpt-4o-mini'), 'the registry list has no OpenAI model')
  assert.ok(allModels.includes('openai/gpt-oss-120b'), 'the registry list has no current Groq model')
  assert.ok(!allModels.includes('llama-3.3-70b-versatile'), 'the registry still lists the deprecated Groq model')
  assert.ok(allModels.includes('claude-sonnet-4-5'), 'the registry list has no Anthropic model')
  assert.ok(allModels.includes('command-a-03-2025'), 'the registry list has no Cohere model')
  assert.ok(allModels.includes('grok-4.7'), 'the registry list has no xAI Grok model')
  assert.ok(allModels.includes('moonshotai/Kimi-K3'), 'the registry list has no Hugging Face Kimi model')
  assert.ok(!allModels.includes('moonshotai/Kimi-K3:together'), 'the registry still lists the unsupported Together route')
})

test('step-keys M5: only guest builder runs send the browser BYOK key', async () => {
  const page = fs.readFileSync(BUILDER_PAGE, 'utf8')
  assert.ok(page.includes('loadByokKey()'), 'the builder never reads the browser BYOK key')
  // The guest workflow post sends its browser key; signed-in runs resolve
  // their provider key from Settings on the server.
  const agentKeySends = (page.match(/\.\.\.\(byokKey \? \{ agentKey: byokKey \} : \{\}\)/g) || []).length
  assert.strictEqual(agentKeySends, 1, `expected only the guest Run handler to send agentKey, found ${agentKeySends}`)
  const signedInRun = page.slice(page.indexOf('const runBody: Record<string, unknown> = {'))
  assert.ok(!signedInRun.includes('agentKey'), 'the signed-in builder run overrides its Settings key')
})
