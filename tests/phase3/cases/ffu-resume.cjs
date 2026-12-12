/**
 * FFU resume tests (Lane A, A-M1).
 *
 * Handler-direct, through the phase-3 require hook (fake DB, fake JWT,
 * fake LLM). Key material below is all placeholder test fixtures — no
 * real key ever appears here, and every assertion that touches a result
 * also asserts the full fixture value never leaks out.
 *
 * What is covered:
 * - (a) A resumed run's executeWorkflowItems ctx carries the agent +
 *   the resolved run key: after resume, the LLM node answers on the
 *   stored key for the agent's provider (not the first stored key) and
 *   with the agent-level model as its pin (proving the agent rode
 *   along, not just the key).
 * - (b) A resume with workflowId '' or with a missing agent still
 *   resumes exactly as today (no agent/key, the LLM fake still
 *   answers) — the fail-soft path.
 * - (c) The shared helper (src/lib/workflow/runKey.ts) returns the
 *   identical first candidate as the old inline block at
 *   runWorkflow.ts:101-158 (caller > agent-saved > stored-for-provider
 *   > first-stored), and the list version extends it with the remaining
 *   stored keys in PRESET_ORDER (duplicates by provider id skipped,
 *   Custom rows without a baseUrl skipped in the sweep).
 *
 * What is NOT covered here, honestly: the live provider answers and
 * the bogus-model 502 probe (the live proof in proof-a-m1.sh runs
 * those against a throwaway server with a real key). No HTTP test can
 * observe them, so that behaviour is NOT_TESTED at this level.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { encrypt } = require('@/lib/crypto')

const { resolveRunAgentKeys, resolveRunAgentKey } = require('@/lib/workflow/runKey')
const { resumeWaitingExecution } = require('@/lib/execution/resume')
const { saveWaitingExecution, getWaitingExecution } = require('@/lib/execution/waitStore')
const { itemFromText, itemsToText } = require('@/lib/nodes/items')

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
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: fields.name || 'FFU resume agent',
    ...(fields.workflow ? { workflow: fields.workflow } : {}),
    ...(fields.llmProvider ? { llmProvider: fields.llmProvider } : {}),
    ...(fields.userApiKey ? { userApiKey: fields.userApiKey } : {}),
    ...(fields.model ? { model: fields.model } : {}),
    status: 'draft',
    createdAt: new Date(),
  })
  return agentId
}

/** trigger → wait (1s, time) → llm (unpinned) → output. */
function waitLlmGraph() {
  return {
    nodes: [
      { id: 'n-trigger', name: 'Input', type: 'trigger', description: 'entry point' },
      { id: 'n-wait', name: 'Wait', type: 'wait', description: 'pause', config: { resumeKind: 'time', amount: 1, unit: 'seconds' } },
      { id: 'n-llm', name: 'LLM', type: 'llm', description: 'answer', config: { systemPrompt: 'Answer briefly.' } },
      { id: 'n-output', name: 'Output', type: 'output', description: 'return' },
    ],
    edges: [
      { id: 'e1', source: 'n-trigger', target: 'n-wait' },
      { id: 'e2', source: 'n-wait', target: 'n-llm' },
      { id: 'e3', source: 'n-llm', target: 'n-output' },
    ],
  }
}

/** A waiting row exactly as the Wait node saves it: paused at n-wait. */
async function seedWaiting(workflowId, graph) {
  const seedItem = itemFromText('Hello, resumed run.')
  const executionId = await saveWaitingExecution(
    {
      executionId: new ObjectId().toHexString(),
      workflowId,
      userId: jwtFake.USER_A_ID,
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
    dbFake.__db,
  )
  const waiting = await getWaitingExecution(executionId, dbFake.__db)
  assert.ok(waiting, 'the seeded waiting row was not found')
  return waiting
}

test('ffu-resume A-M1: a resumed run carries the agent model and the stored run key', async () => {
  // openrouter precedes google in PRESET_ORDER, so the first-stored
  // key would be OpenRouter — the agent names google, so the stored
  // Google key must win, proving the stored-for-provider step.
  await seedStoredKey('openrouter', { key: 'sk-test-ffu-openrouter-2222', model: 'gpt-4o-mini' })
  await seedStoredKey('google', { key: 'test-ffu-google-1111', model: 'gemini-3.5-flash-lite' })
  const graph = waitLlmGraph()
  const agentId = await seedAgent({ llmProvider: 'google', model: 'agent-model-ffu-1', workflow: graph })
  const waiting = await seedWaiting(String(agentId), graph)

  const result = await resumeWaitingExecution(waiting)

  assert.strictEqual(result.status, 'success', `resumed run did not succeed: ${JSON.stringify(result.nodeResults)}`)
  assert.ok(itemsToText(result.output).includes('TEST-LLM-ANSWER'), `resumed run did not answer: ${itemsToText(result.output)}`)
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'the post-resume LLM node never called the model')
  // R1: the always-on critic evaluates the resumed node's output — the
  // last call is the verdict, so the key/model pins read the last
  // NON-critic call.
  const nodeCalls = calls.filter((c) => !llmFake.isCriticCall(c))
  assert.strictEqual(calls.filter((c) => llmFake.isCriticCall(c)).length, 1, 'the resumed LLM node must be critic-evaluated once')
  const last = nodeCalls[nodeCalls.length - 1]
  assert.strictEqual(last.agentKey.provider, 'google', 'the resumed run did not use the stored Google key')
  assert.strictEqual(last.agentKey.key, 'test-ffu-google-1111', 'the resumed run did not use the stored Google key value')
  // The agent rode along: its model is the node's fallback pin.
  assert.strictEqual(last.model, 'agent-model-ffu-1', 'the agent model did not reach the post-resume LLM node')
  // No key material leaks into the resumed run's result.
  assert.ok(!JSON.stringify(result).includes('test-ffu-google-1111'), 'stored key leaked into the resumed run result')
  assert.ok(!JSON.stringify(result).includes('sk-test-ffu-openrouter-2222'), 'unselected stored key leaked into the resumed run result')
  // The waiting row is gone: the resume ran once.
  assert.strictEqual(await getWaitingExecution(waiting.executionId, dbFake.__db), null, 'the waiting row was not deleted by the resume')
})

test('ffu-resume A-M1: a resume with an empty workflowId still resumes as today', async () => {
  const graph = waitLlmGraph()
  const waiting = await seedWaiting('', graph)

  const result = await resumeWaitingExecution(waiting)

  assert.strictEqual(result.status, 'success', `empty-workflowId resume did not succeed: ${JSON.stringify(result.nodeResults)}`)
  assert.ok(itemsToText(result.output).includes('TEST-LLM-ANSWER'), 'empty-workflowId resume did not answer')
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'the post-resume LLM node never called the model')
  const last = calls[calls.length - 1]
  assert.strictEqual(last.agentKey, undefined, 'a resume with no agent must not invent a run key')
  assert.strictEqual(last.model, undefined, 'a resume with no agent must not invent a model pin')
})

test('ffu-resume A-M1: a resume with a missing agent still resumes as today', async () => {
  const graph = waitLlmGraph()
  const waiting = await seedWaiting(new ObjectId().toHexString(), graph)

  const result = await resumeWaitingExecution(waiting)

  assert.strictEqual(result.status, 'success', `missing-agent resume did not succeed: ${JSON.stringify(result.nodeResults)}`)
  assert.ok(itemsToText(result.output).includes('TEST-LLM-ANSWER'), 'missing-agent resume did not answer')
  const calls = llmFake.__calls()
  assert.ok(calls.length >= 1, 'the post-resume LLM node never called the model')
  const last = calls[calls.length - 1]
  assert.strictEqual(last.agentKey, undefined, 'a resume with a gone agent must not invent a run key')
})

test('ffu-resume A-M1: the shared helper returns the old inline block first candidate, in order', async () => {
  await seedStoredKey('openrouter', { key: 'sk-test-ffu-openrouter-2222', model: 'gpt-4o-mini' })
  await seedStoredKey('google', { key: 'test-ffu-google-1111', model: 'gemini-3.5-flash-lite' })
  const db = dbFake.__db
  const userId = jwtFake.USER_A_ID
  const providersOf = (keys) => keys.map((k) => k.provider)

  // Stored-for-provider beats first-stored: the agent names google,
  // openrouter precedes it in PRESET_ORDER, so the old block returned
  // the Google key — and the list extends with the OpenRouter key.
  let keys = await resolveRunAgentKeys(db, userId, { llmProvider: 'google' })
  assert.deepStrictEqual(providersOf(keys), ['google', 'openrouter'], 'stored-for-provider did not win, or the list did not extend in preset order')
  assert.strictEqual(keys[0].key, 'test-ffu-google-1111', 'the first candidate is not the stored Google key')
  const firstKey = await resolveRunAgentKey(db, userId, { llmProvider: 'google' })
  assert.strictEqual(firstKey && firstKey.key, 'test-ffu-google-1111', 'resolveRunAgentKey did not return the first candidate')

  // Caller BYOK beats everything.
  keys = await resolveRunAgentKeys(db, userId, { llmProvider: 'google' }, {
    provider: 'groq', key: 'gsk-test-ffu-caller-3333', model: 'llama-3.3-70b-versatile',
  })
  assert.deepStrictEqual(providersOf(keys), ['groq', 'google', 'openrouter'], 'the caller key did not win, or duplicates were not skipped by provider id')
  assert.strictEqual(keys[0].key, 'gsk-test-ffu-caller-3333', 'the first candidate is not the caller key')

  // Agent-saved beats stored-for-provider, and the agent model rides
  // along; the stored key for the same provider is skipped as a
  // duplicate, so the list continues with the next stored key.
  keys = await resolveRunAgentKeys(db, userId, {
    llmProvider: 'google',
    userApiKey: encrypt('test-ffu-agent-4444'),
    model: 'agent-model-ffu-1',
  })
  assert.deepStrictEqual(providersOf(keys), ['google', 'openrouter'], 'the agent-saved key did not win, or the stored same-provider key was not skipped')
  assert.strictEqual(keys[0].key, 'test-ffu-agent-4444', 'the first candidate is not the agent-saved key')
  assert.strictEqual(keys[0].model, 'agent-model-ffu-1', 'the agent model did not ride on the agent-saved key')

  // No provider named: the first stored key in preset order wins.
  keys = await resolveRunAgentKeys(db, userId, {})
  assert.deepStrictEqual(providersOf(keys), ['openrouter', 'google'], 'with no provider the first stored key in preset order did not win')

  // Guests get no stored keys — only an explicit caller key.
  keys = await resolveRunAgentKeys(db, 'guest', { llmProvider: 'google' })
  assert.deepStrictEqual(keys, [], 'a guest must not resolve stored keys')
  keys = await resolveRunAgentKeys(db, 'guest', { llmProvider: 'google' }, {
    provider: 'google', key: 'test-ffu-guest-caller-6666',
  })
  assert.deepStrictEqual(providersOf(keys), ['google'], 'a guest caller key was not honoured')
})

test('ffu-resume A-M1: the shared helper skips unusable Custom rows and backfills an agent Custom key', async () => {
  await seedStoredKey('openrouter', { key: 'sk-test-ffu-openrouter-2222', model: 'gpt-4o-mini' })
  await seedStoredKey('custom', { key: 'test-ffu-custom-5555' })
  const db = dbFake.__db
  const userId = jwtFake.USER_A_ID
  const providersOf = (keys) => keys.map((k) => k.provider)

  // A Custom row with no baseUrl has nowhere to send a request, so the
  // sweep skips it instead of returning it as a candidate.
  let keys = await resolveRunAgentKeys(db, userId, {})
  assert.deepStrictEqual(providersOf(keys), ['openrouter'], 'an unusable Custom row (no baseUrl) was not skipped')

  // With a baseUrl + model saved, the stored Custom key is a real
  // candidate, last in PRESET_ORDER. (One row per provider, as POST
  // /api/keys keeps it — so the row is updated, not duplicated.)
  await dbFake.__db.collection('api_keys').updateOne(
    { userId: jwtFake.USER_A_ID, provider: 'custom' },
    { $set: { encryptedKey: encrypt('test-ffu-custom-7777'), baseUrl: 'https://custom.test/v1', model: 'custom-model-1' } },
  )
  keys = await resolveRunAgentKeys(db, userId, {})
  assert.deepStrictEqual(providersOf(keys), ['openrouter', 'custom'], 'a usable stored Custom key was not listed')
  assert.strictEqual(keys[1].baseUrl, 'https://custom.test/v1', 'the stored Custom baseUrl did not ride along')
  assert.strictEqual(keys[1].model, 'custom-model-1', 'the stored Custom model did not ride along')

  // An agent-saved Custom key takes its baseUrl — and its model, when
  // the agent has none — from the stored Custom row.
  keys = await resolveRunAgentKeys(db, userId, {
    llmProvider: 'custom',
    userApiKey: encrypt('test-ffu-custom-agent-8888'),
  })
  assert.strictEqual(keys[0].provider, 'custom', 'the agent-saved Custom key did not win')
  assert.strictEqual(keys[0].key, 'test-ffu-custom-agent-8888', 'the agent-saved Custom key value is wrong')
  assert.strictEqual(keys[0].baseUrl, 'https://custom.test/v1', 'the agent Custom key did not take the stored baseUrl')
  assert.strictEqual(keys[0].model, 'custom-model-1', 'the agent Custom key did not take the stored model')
})

test('ffu-resume A-M1: an undecryptable agent-saved key fails with the old 502, not a silent fall-through', async () => {
  await seedStoredKey('google', { key: 'test-ffu-google-1111', model: 'gemini-3.5-flash-lite' })
  let error
  try {
    await resolveRunAgentKeys(dbFake.__db, jwtFake.USER_A_ID, {
      llmProvider: 'google',
      userApiKey: 'not-a-ciphertext',
    })
  } catch (e) {
    error = e
  }
  assert.ok(error, 'an undecryptable agent-saved key did not throw')
  assert.match(error.message, /could not be decrypted/, `wrong error message: ${error.message}`)
  assert.strictEqual(error.status, 502, `wrong error status: ${error.status}`)
})
