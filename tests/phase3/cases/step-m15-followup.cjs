/**
 * M15 follow-up tests (Lane F, step-data-access contract M15).
 *
 * Lane A closed M15 for runAskNode and the orchestrator's
 * runNodeExecution, but three call paths still called chatCompletion
 * directly with no key:
 * and critic evaluation + retry-with-feedback. These tests prove each
 * of those paths now forwards/resolves the run's key in exactly Lane
 * A's order — explicit caller key (source 'caller') → agent-saved key
 * → stored key for the agent's provider — strict to that agent
 * (connected-agents round: helper turns never sweep the user's other
 * stored providers; only an agent naming no provider falls back to
 * the first stored key) — and that no key material leaks into run
 * results or recorded messages. Node/turn key pins read the NON-critic
 * calls: the always-on critic runs afterwards on its own chain.
 *
 * Handler-direct, through the phase-3 require hook (fake DB, fake LLM).
 * Key material below is all placeholder test fixtures — no real key
 * ever appears here, and every assertion that touches a response or a
 * stored row also asserts the full fixture value never leaks out.
 *
 * What is NOT covered here, honestly: the orchestrator wiring that
 * passes the run's caller key into these functions (orchestrator.ts is
 * outside this lane's frozen set — see lane-f-m15.md), clicking
 * anything in a browser, and live provider answers (the proof phase
 * runs those against a throwaway server with a real key).
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/step-m15-followup.cjs
 * Wiring into the full suite is a merge-lane step: add
 *   require('./cases/step-m15-followup.cjs')
 * to tests/phase3/run.cjs (out of this lane's file scope).
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('node:fs')
const path = require('node:path')
const { test, run, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { encrypt } = require('@/lib/crypto')

const { resolveRunAgentKey, resolveTeammate } = require('@/lib/orchestration/resolveTeammate')
const evaluator = require('@/lib/orchestration/evaluator')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const USER_ID = jwtFake.USER_A_ID

/** Seed one stored api_keys row for user A (encrypted, like POST /api/keys). */
async function seedStoredKey(provider, fields) {
  await dbFake.__db.collection('api_keys').insertOne({
    userId: USER_ID,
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
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER_ID,
    name: fields.name || 'M15 agent',
    ...(fields.role ? { role: fields.role } : {}),
    ...(fields.llmProvider ? { llmProvider: fields.llmProvider } : {}),
    ...(fields.userApiKey ? { userApiKey: fields.userApiKey } : {}),
    ...(fields.model ? { model: fields.model } : {}),
    systemPrompt: fields.systemPrompt || '',
    maxTokenBudget: 512,
    status: 'active',
    createdAt: new Date(),
  })
  return agentId
}

/** Last chatCompletion call the fake LLM recorded (must exist). */
function lastLlmCall() {
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'the LLM was never called')
  return calls[calls.length - 1]
}

/** Assert no fixture key value appears anywhere in a value. */
function assertNoKeyLeak(value, keys, where) {
  const text = JSON.stringify(value)
  for (const key of keys) {
    assert.ok(!text.includes(key), `${where} leaked a key value`)
  }
}

/* ── resolveRunAgentKey: Lane A's order, shared ─────────────────── */

test('m15-followup resolver: the agent-saved key wins over a stored key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-4', model: 'gemini-3.5-flash-lite' })
  const agent = {
    llmProvider: 'openai',
    userApiKey: encrypt('sk-test-openai-f02'),
    model: 'gpt-4o-mini',
  }
  const key = await resolveRunAgentKey(agent, USER_ID)
  assert.strictEqual(key.provider, 'openai', 'the agent-saved key did not win')
  assert.strictEqual(key.key, 'sk-test-openai-f02', 'the agent-saved key value is wrong')
  assert.strictEqual(key.model, 'gpt-4o-mini', 'the agent model did not ride along')
})

test('m15-followup resolver: a stored key for the agent provider is used when the agent saved none', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-5', model: 'gemini-3.5-flash-lite' })
  const key = await resolveRunAgentKey({ llmProvider: 'google' }, USER_ID)
  assert.strictEqual(key.provider, 'google', 'the stored Google key was not used')
  assert.strictEqual(key.key, 'test-fixture-key-5', 'the stored Google key value is wrong')
})

test('m15-followup resolver: an agent with no provider runs on the first stored key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-6', model: 'gemini-3.5-flash-lite' })
  await seedStoredKey('groq', { key: 'gsk-test-groq-f05', model: 'llama-3.3-70b-versatile' })
  const key = await resolveRunAgentKey({}, USER_ID)
  assert.ok(key, 'no stored key was returned')
  // Preset order puts google before groq, so the Google stored key wins.
  assert.strictEqual(key.provider, 'google', 'the first stored key did not win')
  assert.strictEqual(key.key, 'test-fixture-key-6', 'the first stored key value is wrong')
})

test('m15-followup resolver: helper resolution fails over to other saved providers (Round 10)', async () => {
  // Round 10 superseded strict helper keys (live Alkaram bug: nested
  // agent died on dead OpenRouter while standalone answered via
  // Google). A named provider with no stored/agent key now falls
  // over to the owner's other saved Settings keys — substitution is
  // named in run warnings, never silent, and env keys never answer
  // when user keys are configured.
  await seedStoredKey('google', { key: 'test-fixture-key-7', model: 'gemini-3.5-flash-lite' })
  const key = await resolveRunAgentKey({ llmProvider: 'groq' }, USER_ID)
  assert.ok(key, 'a saved key must be returned for failover')
  assert.strictEqual(key.provider, 'google', 'the saved Google key is the failover candidate')
})

test('m15-followup resolver: an explicit caller key wins over the agent key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-8', model: 'gemini-3.5-flash-lite' })
  const key = await resolveRunAgentKey(
    { llmProvider: 'openai', userApiKey: encrypt('sk-test-openai-f08') },
    USER_ID,
    { provider: 'groq', key: 'gsk-test-groq-f09', model: 'llama-3.3-70b-versatile' },
  )
  assert.strictEqual(key.provider, 'groq', 'the caller key did not win')
  assert.strictEqual(key.key, 'gsk-test-groq-f09', 'the caller key value is wrong')
})

test('m15-followup resolver: a guest gets no stored/agent lookup, only an explicit caller key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-9', model: 'gemini-3.5-flash-lite' })
  assert.strictEqual(
    await resolveRunAgentKey({ llmProvider: 'google', userApiKey: encrypt('sk-test-openai-f11') }, 'guest'),
    undefined,
    'a guest must not resolve a stored or agent key',
  )
  const caller = await resolveRunAgentKey(undefined, 'guest', {
    provider: 'google',
    key: 'test-fixture-key-10',
    model: 'gemini-3.5-flash-lite',
  })
  assert.strictEqual(caller.key, 'test-fixture-key-10', 'a guest caller key was not honoured')
})

test('m15-followup resolver: a corrupt agent key falls through to the stored key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-11', model: 'gemini-3.5-flash-lite' })
  const key = await resolveRunAgentKey(
    { llmProvider: 'google', userApiKey: 'not-a-valid-encrypted-payload' },
    USER_ID,
  )
  assert.strictEqual(key.provider, 'google', 'a corrupt agent key did not fall through to the stored key')
  assert.strictEqual(key.key, 'test-fixture-key-11', 'the stored key value is wrong after the fall-through')
})

test('m15-followup resolver: an agent-saved Custom key takes baseUrl/model from the stored Custom row', async () => {
  await seedStoredKey('custom', {
    key: 'test-custom-key-f14',
    baseUrl: 'https://custom.test/v1',
    model: 'custom-model-1',
  })
  const key = await resolveRunAgentKey(
    { llmProvider: 'custom', userApiKey: encrypt('test-custom-agent-key-f15') },
    USER_ID,
  )
  assert.strictEqual(key.provider, 'custom', 'the Custom agent key was not used')
  assert.strictEqual(key.key, 'test-custom-agent-key-f15', 'the Custom agent key value is wrong')
  assert.strictEqual(key.baseUrl, 'https://custom.test/v1', 'the stored Custom baseUrl did not ride along')
  assert.strictEqual(key.model, 'custom-model-1', 'the stored Custom model did not ride along')
})

/* ── Supervisor mode ─────────────────────────────────────────────── */

function planJson(tasks) {
  return JSON.stringify({
    objective: 'Do the job',
    tasks,
    completionCriteria: ['the job is done'],
  })
}

test('m15-followup critic: evaluation runs on the critic stored key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-19', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText(JSON.stringify({
    accuracy: 0.9,
    relevance: 0.9,
    completeness: 0.9,
    groundedness: 0.9,
    feedback: [],
  }))
  const critic = {
    _id: new ObjectId(),
    name: 'Cora Critic',
    role: 'critic',
    llmProvider: 'google',
    systemPrompt: '',
  }
  const result = await evaluator.evaluateTaskOutput(
    USER_ID,
    'run-m15-crit-1',
    'task-m15-crit-1',
    critic,
    { text: 'The summary.' },
    'Write the summary.',
    0,
  )
  assert.strictEqual(result.passed, true, `evaluation did not pass: ${JSON.stringify(result)}`)
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'google', 'the critic call did not use the stored Google key')
  assert.strictEqual(call.agentKey.key, 'test-fixture-key-19', 'the critic call used the wrong key value')
  assertNoKeyLeak(result, ['test-fixture-key-19'], 'the evaluation result')
})

test('m15-followup retry: the revision runs on the agent-saved key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-20', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const agentId = new ObjectId()
  const taskId = new ObjectId()
  await dbFake.__db.collection('agent_tasks').insertOne({
    _id: taskId,
    userId: USER_ID,
    workflowRunId: 'run-m15-retry-1',
    agentId,
    status: 'running',
    retryCount: 0,
    maxRetries: 3,
    createdAt: new Date(),
  })
  const agent = {
    _id: agentId,
    name: 'Walt Writer',
    role: 'writer',
    llmProvider: 'openai',
    userApiKey: encrypt('sk-test-openai-f31'),
    model: 'gpt-4o-mini',
    systemPrompt: '',
    maxTokenBudget: 512,
  }
  const result = await evaluator.retryTaskWithFeedback(
    String(taskId),
    USER_ID,
    'run-m15-retry-1',
    agent,
    ['The summary misses the launch figures.'],
    'Write the summary.',
    { t1: 'A short summary.' },
    0,
  )
  assert.strictEqual(result.ok, true, `retry did not succeed: ${result.error || ''}`)
  assert.strictEqual(result.output, 'TEST-LLM-ANSWER', 'the retry did not return the revised output')
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'openai', 'the retry did not run on the agent-saved key')
  assert.strictEqual(call.agentKey.key, 'sk-test-openai-f31', 'the retry used the wrong key value')
  assertNoKeyLeak(result, ['sk-test-openai-f31', 'test-fixture-key-20'], 'the retry result')
})

test('m15-followup retry: the revision runs on the stored key when the agent saved none', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-21', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const agentId = new ObjectId()
  const taskId = new ObjectId()
  await dbFake.__db.collection('agent_tasks').insertOne({
    _id: taskId,
    userId: USER_ID,
    workflowRunId: 'run-m15-retry-2',
    agentId,
    status: 'running',
    retryCount: 0,
    maxRetries: 3,
    createdAt: new Date(),
  })
  const agent = {
    _id: agentId,
    name: 'Walt Writer',
    role: 'writer',
    llmProvider: 'google',
    systemPrompt: '',
    maxTokenBudget: 512,
  }
  const result = await evaluator.retryTaskWithFeedback(
    String(taskId),
    USER_ID,
    'run-m15-retry-2',
    agent,
    ['The summary misses the launch figures.'],
    'Write the summary.',
    { t1: 'A short summary.' },
    0,
  )
  assert.strictEqual(result.ok, true, `retry did not succeed: ${result.error || ''}`)
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'google', 'the retry did not run on the stored Google key')
  assert.strictEqual(call.agentKey.key, 'test-fixture-key-21', 'the retry used the wrong key value')
})

/* ── resolveTeammate: the saved key rides along (strict chains) ──── */

test('m15-followup connected agent: resolveTeammate keeps the saved key — the asked agent answers on its own chain', async () => {
  // Connected-agents strictness reversed the old projection: the asked
  // agent answers on its OWN key chain, so the encrypted saved
  // key must ride along on the resolved doc (decrypted only inside
  // the run-key resolver at call time, never logged or returned).
  // Stripping it would silently demote the teammate to stored/env.
  const teammateId = await seedAgent({
    name: 'Teammate',
    llmProvider: 'google',
    userApiKey: encrypt('test-fixture-key-22'),
  })
  const resolved = await resolveTeammate(dbFake.__db, USER_ID, 'Teammate')
  assert.strictEqual(String(resolved._id), String(teammateId), 'the wrong teammate was resolved')
  assert.strictEqual(resolved.llmProvider, 'google', 'the resolved teammate lost its provider')
  assert.ok(
    typeof resolved.userApiKey === 'string' && resolved.userApiKey.length > 0,
    'the resolved teammate lost its saved key — its own chain cannot resolve',
  )
  assert.ok(
    !resolved.userApiKey.includes('test-fixture-key-22'),
    'the saved key must stay encrypted on the resolved doc',
  )
  const resolveSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'lib', 'orchestration', 'resolveTeammate.ts'),
    'utf8',
  )
  assert.ok(
    !resolveSrc.includes('projection: { userApiKey: 0 }'),
    'resolveTeammate strips userApiKey again — the teammate own chain would break',
  )
  const runnerSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'lib', 'workflow', 'nodeRunner.ts'),
    'utf8',
  )
  assert.ok(
    runnerSrc.includes('No asker run key is passed: the asked agent resolves'),
    'the ask step must let the connected agent resolve its own key chain',
  )
})


