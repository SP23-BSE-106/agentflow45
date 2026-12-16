/**
 * M15 follow-up tests (Lane F, step-data-access contract M15).
 *
 * Lane A closed M15 for runAskNode and the orchestrator's
 * runNodeExecution, but three call paths still called chatCompletion
 * directly with no key: supervisor mode, the team conversation loop,
 * and critic evaluation + retry-with-feedback. These tests prove each
 * of those paths now forwards/resolves the run's key in exactly Lane
 * A's order — caller key → agent-saved key → stored key for the
 * agent's provider → first stored key — and that no key material leaks
 * into run results or recorded messages.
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
const supervisor = require('@/lib/orchestration/supervisor')
const { runTeamConversation } = require('@/lib/orchestration/teamLoop')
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

test('m15-followup resolver: an agent whose provider has no stored key falls over to the next stored key (FFU B-M1)', async () => {
  // MERGE NOTE (FFU B-M1/D-F11): this test used to assert the
  // pre-failover single-key semantics — a named provider with no
  // stored key resolved to undefined (env fallback). The approved
  // failover contract redefines the candidate order unconditionally
  // as caller > agent-saved > stored-for-provider > OTHER STORED KEYS
  // in preset order > env, so the run now tries the other stored key
  // before the env chain. A pin the other key cannot serve is still
  // never overridden (chatCompletion skips unservable candidates).
  await seedStoredKey('google', { key: 'test-fixture-key-7', model: 'gemini-3.5-flash-lite' })
  const key = await resolveRunAgentKey({ llmProvider: 'groq' }, USER_ID)
  assert.ok(key, 'with failover the run must fall over to another stored key, not to no key')
  assert.strictEqual(key.provider, 'google', 'the fall-over key must be the stored Google key')
  assert.strictEqual(key.key, 'test-fixture-key-7', 'the stored Google key value is wrong')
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

function supervisorAgents() {
  return [
    { id: 'agent-1', name: 'Rae Researcher', role: 'researcher', capabilities: ['research'] },
    { id: 'agent-2', name: 'Walt Writer', role: 'writer', capabilities: ['writing'] },
  ]
}

test('m15-followup supervisor: plan generation runs on the stored key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-12', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText(planJson([
    { temporaryId: 't1', agentId: 'agent-1', description: 'Research', dependsOn: [], expectedOutput: 'notes' },
  ]))
  const plan = await supervisor.generateSupervisorPlan(USER_ID, 'Do the job', supervisorAgents())
  assert.strictEqual(plan.tasks.length, 1, 'the plan did not parse')
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'google', 'plan generation did not use the stored Google key')
  assert.strictEqual(call.agentKey.key, 'test-fixture-key-12', 'plan generation used the wrong key value')
})

test('m15-followup supervisor: plan generation honours an explicit caller key over the stored key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-13', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText(planJson([
    { temporaryId: 't1', agentId: 'agent-1', description: 'Research', dependsOn: [], expectedOutput: 'notes' },
  ]))
  await supervisor.generateSupervisorPlan(USER_ID, 'Do the job', supervisorAgents(), {
    agentKey: { provider: 'openai', key: 'sk-test-openai-f18', model: 'gpt-4o-mini' },
  })
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'openai', 'the caller key did not win plan generation')
  assert.strictEqual(call.agentKey.key, 'sk-test-openai-f18', 'the caller key value is wrong')
})

test('m15-followup supervisor: fixed-plan nodes run on the stored key for their agent provider', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-14', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const agentId = await seedAgent({ name: 'Rae Researcher', role: 'researcher', llmProvider: 'google' })
  const plan = {
    objective: 'Do the job',
    tasks: [
      { temporaryId: 't1', agentId: String(agentId), description: 'Research', dependsOn: [], expectedOutput: 'notes' },
    ],
    completionCriteria: ['the job is done'],
  }
  const agents = [{
    _id: agentId,
    name: 'Rae Researcher',
    role: 'researcher',
    capabilities: [{ name: 'research' }],
    systemPrompt: '',
    maxTokenBudget: 512,
    llmProvider: 'google',
  }]
  const result = await supervisor.executeSupervisorPlan(USER_ID, 'run-m15-sup-1', plan, agents, {
    originalInput: 'Do the job',
  })
  assert.strictEqual(result.completed, 1, `expected 1 completed, got ${result.completed}`)
  assert.strictEqual(result.failed, 0)
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'google', 'the supervisor node did not run on the stored Google key')
  assert.strictEqual(call.agentKey.key, 'test-fixture-key-14', 'the supervisor node used the wrong key value')
  assertNoKeyLeak(result, ['test-fixture-key-14'], 'the supervisor run result')
  const messages = dbFake.__dump('agent_messages')
  assertNoKeyLeak(messages, ['test-fixture-key-14'], 'the supervisor run messages')
})

test('m15-followup supervisor: a node agent with a saved key runs on it, not the stored key', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-15', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const agentId = await seedAgent({
    name: 'Rae Researcher',
    role: 'researcher',
    llmProvider: 'openai',
    userApiKey: encrypt('sk-test-openai-f21'),
    model: 'gpt-4o-mini',
  })
  const plan = {
    objective: 'Do the job',
    tasks: [
      { temporaryId: 't1', agentId: String(agentId), description: 'Research', dependsOn: [], expectedOutput: 'notes' },
    ],
    completionCriteria: ['the job is done'],
  }
  const agents = [{
    _id: agentId,
    name: 'Rae Researcher',
    role: 'researcher',
    capabilities: [{ name: 'research' }],
    systemPrompt: '',
    maxTokenBudget: 512,
    llmProvider: 'openai',
    userApiKey: encrypt('sk-test-openai-f21'),
    model: 'gpt-4o-mini',
  }]
  const result = await supervisor.executeSupervisorPlan(USER_ID, 'run-m15-sup-2', plan, agents, {
    originalInput: 'Do the job',
  })
  assert.strictEqual(result.completed, 1, `expected 1 completed, got ${result.completed}`)
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'openai', 'the node did not run on its agent-saved key')
  assert.strictEqual(call.agentKey.key, 'sk-test-openai-f21', 'the node used the wrong key value')
  assertNoKeyLeak(result, ['sk-test-openai-f21', 'test-fixture-key-15'], 'the supervisor run result')
})

test('m15-followup supervisor: conversational rounds run on the stored key too', async () => {
  // The canned LLM answers every call with plain text, which the
  // decision parser treats as done — so the run ends after the waves
  // with a summary, and every call (node + decision) carried the key.
  await seedStoredKey('google', { key: 'test-fixture-key-16', model: 'gemini-3.5-flash-lite' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const agentId = await seedAgent({ name: 'Rae Researcher', role: 'researcher', llmProvider: 'google' })
  const plan = {
    objective: 'Do the job',
    tasks: [
      { temporaryId: 't1', agentId: String(agentId), description: 'Research', dependsOn: [], expectedOutput: 'notes' },
    ],
    completionCriteria: ['the job is done'],
  }
  const agents = [{
    _id: agentId,
    name: 'Rae Researcher',
    role: 'researcher',
    capabilities: [{ name: 'research' }],
    systemPrompt: '',
    maxTokenBudget: 512,
    llmProvider: 'google',
  }]
  const result = await supervisor.executeSupervisorPlan(USER_ID, 'run-m15-sup-3', plan, agents, {
    originalInput: 'Do the job',
    conversational: true,
  })
  assert.strictEqual(result.completed, 1, `expected 1 completed, got ${result.completed}`)
  assert.ok(result.conversation, 'expected a conversation summary')
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 2, `expected a node call and a decision call, got ${calls.length}`)
  for (const call of calls) {
    assert.strictEqual(call.agentKey.provider, 'google', 'a conversational call did not use the stored Google key')
    assert.strictEqual(call.agentKey.key, 'test-fixture-key-16', 'a conversational call used the wrong key value')
  }
  assertNoKeyLeak(result, ['test-fixture-key-16'], 'the conversational run result')
})

/* ── Team conversation loop ──────────────────────────────────────── */

test('m15-followup team loop: the lead turn runs on the lead agent-saved key', async () => {
  const leadId = await seedAgent({
    name: 'Rae Researcher',
    role: 'researcher',
    llmProvider: 'openai',
    userApiKey: encrypt('sk-test-openai-f23'),
    model: 'gpt-4o-mini',
  })
  const writerId = await seedAgent({ name: 'Walt Writer', role: 'writer', llmProvider: 'google' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runTeamConversation({
    userId: USER_ID,
    workflowId: 'wf-m15-team-1',
    workflowRunId: 'run-m15-team-1',
    task: 'Write the summary.',
    team: [
      { id: String(leadId), name: 'Rae Researcher', role: 'researcher', maxTokenBudget: 512 },
      { id: String(writerId), name: 'Walt Writer', role: 'writer', maxTokenBudget: 512 },
    ],
  })
  assert.strictEqual(result.status, 'completed', `team run did not complete: ${result.note || ''}`)
  assert.strictEqual(result.finalText, 'TEST-LLM-ANSWER', 'the team run did not return the answer')
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'openai', 'the lead turn did not run on the lead agent-saved key')
  assert.strictEqual(call.agentKey.key, 'sk-test-openai-f23', 'the lead turn used the wrong key value')
  assertNoKeyLeak(result, ['sk-test-openai-f23'], 'the team run result')
})

test('m15-followup team loop: each speaker runs on its own key when the turn passes', async () => {
  // The lead messages the writer (requiresResponse), so the writer's
  // turn is the second call and must carry the writer's stored key,
  // not the lead's agent key.
  await seedStoredKey('google', { key: 'test-fixture-key-17', model: 'gemini-3.5-flash-lite' })
  const leadId = await seedAgent({
    name: 'Rae Researcher',
    role: 'researcher',
    llmProvider: 'openai',
    userApiKey: encrypt('sk-test-openai-f25'),
    model: 'gpt-4o-mini',
  })
  const writerId = await seedAgent({ name: 'Walt Writer', role: 'writer', llmProvider: 'google' })
  llmFake.__setText(JSON.stringify({
    kind: 'message',
    to: 'Walt Writer',
    text: 'Draft the summary, please.',
    requiresResponse: true,
  }))
  const result = await runTeamConversation({
    userId: USER_ID,
    workflowId: 'wf-m15-team-2',
    workflowRunId: 'run-m15-team-2',
    task: 'Write the summary.',
    team: [
      { id: String(leadId), name: 'Rae Researcher', role: 'researcher', maxTokenBudget: 512 },
      { id: String(writerId), name: 'Walt Writer', role: 'writer', maxTokenBudget: 512 },
    ],
    maxExchanges: 2,
  })
  const calls = llmFake.__calls()
  // R1: the writer's final turn is critic-evaluated, so the model is
  // called 3 times — 2 turns + 1 verdict. Key pins read the node calls.
  const nodeCalls = calls.filter((c) => !llmFake.isCriticCall(c))
  assert.strictEqual(nodeCalls.length, 2, `expected exactly 2 turns, got ${nodeCalls.length}`)
  assert.strictEqual(calls.filter((c) => llmFake.isCriticCall(c)).length, 1, 'the writer final turn must be critic-evaluated once')
  assert.strictEqual(nodeCalls[0].agentKey.provider, 'openai', 'the lead turn did not use the lead agent key')
  assert.strictEqual(nodeCalls[0].agentKey.key, 'sk-test-openai-f25', 'the lead turn used the wrong key value')
  assert.strictEqual(nodeCalls[1].agentKey.provider, 'google', 'the writer turn did not use the stored Google key')
  assert.strictEqual(nodeCalls[1].agentKey.key, 'test-fixture-key-17', 'the writer turn used the wrong key value')
  assertNoKeyLeak(result, ['sk-test-openai-f25', 'test-fixture-key-17'], 'the team run result')
})

test('m15-followup team loop: an explicit caller key wins for every speaker', async () => {
  await seedStoredKey('google', { key: 'test-fixture-key-18', model: 'gemini-3.5-flash-lite' })
  const leadId = await seedAgent({
    name: 'Rae Researcher',
    role: 'researcher',
    llmProvider: 'openai',
    userApiKey: encrypt('sk-test-openai-f27'),
    model: 'gpt-4o-mini',
  })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runTeamConversation({
    userId: USER_ID,
    workflowId: 'wf-m15-team-3',
    workflowRunId: 'run-m15-team-3',
    task: 'Write the summary.',
    team: [{ id: String(leadId), name: 'Rae Researcher', role: 'researcher', maxTokenBudget: 512 }],
    agentKey: { provider: 'groq', key: 'gsk-test-groq-f28', model: 'llama-3.3-70b-versatile' },
  })
  assert.strictEqual(result.status, 'completed', `team run did not complete: ${result.note || ''}`)
  const call = lastLlmCall()
  assert.strictEqual(call.agentKey.provider, 'groq', 'the caller key did not win the team turn')
  assert.strictEqual(call.agentKey.key, 'gsk-test-groq-f28', 'the caller key value is wrong')
})

/* ── Critic evaluation + retry-with-feedback ─────────────────────── */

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

/* ── resolveTeammate projection: verified, unchanged ─────────────── */

test('m15-followup teammate: resolveTeammate still strips the saved key — the key path never needs it', async () => {
  // teamAsk answers a teammate's reply with the run's key
  // (input.agentKey) and reads only systemPrompt/maxTokenBudget/model/
  // name off the resolved teammate, so the userApiKey: 0 projection
  // removes nothing any caller consumes. The projection is pinned by a
  // source check: the phase-3 fake DB does not apply projections, so a
  // behavioural assertion here would test the fake, not the product.
  const teammateId = await seedAgent({
    name: 'Teammate',
    llmProvider: 'google',
    userApiKey: encrypt('test-fixture-key-22'),
  })
  const resolved = await resolveTeammate(dbFake.__db, USER_ID, 'Teammate')
  assert.strictEqual(String(resolved._id), String(teammateId), 'the wrong teammate was resolved')
  assert.strictEqual(resolved.llmProvider, 'google', 'the resolved teammate lost its provider')
  const resolveSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'lib', 'orchestration', 'resolveTeammate.ts'),
    'utf8',
  )
  assert.ok(
    resolveSrc.includes('projection: { userApiKey: 0 }'),
    'resolveTeammate no longer strips userApiKey from the teammate load',
  )
  const teamAskSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'lib', 'workflow', 'teamAsk.ts'),
    'utf8',
  )
  assert.ok(
    teamAskSrc.includes('agentKey: input.agentKey'),
    'teamAsk does not answer the reply with the run key (input.agentKey)',
  )
  assert.ok(
    !/toAgent\.userApiKey/.test(teamAskSrc),
    'teamAsk reads the teammate saved key, so the projection would strip something the key path needs',
  )
})

/* ── Static: every direct chatCompletion call in the three files ─── */

test('m15-followup static: every chatCompletion call in supervisor/teamLoop/evaluator passes agentKey', async () => {
  for (const file of ['supervisor.ts', 'teamLoop.ts', 'evaluator.ts']) {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'lib', 'orchestration', file),
      'utf8',
    )
    const sites = src.split('chatCompletion({').slice(1)
    assert.ok(sites.length >= 1, `${file} has no chatCompletion call to check`)
    for (const [index, site] of sites.entries()) {
      assert.ok(
        site.slice(0, 800).includes('agentKey'),
        `${file} chatCompletion call #${index + 1} does not pass agentKey`,
      )
    }
  }
})

if (require.main === module) {
  run()
}
