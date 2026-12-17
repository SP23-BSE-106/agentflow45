/**
 * Connected-agents honesty regressions (2026-12-16 audit lane).
 * Each test pins one audit bug so it cannot silently return:
 * helper key failover (Round 10 superseded strict helper keys —
 * see round10-live-bugs.cjs), scheduler settling, critic
 * parse/floor, retryable word boundaries.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const { encrypt } = require('@/lib/crypto')
const { resolveRunAgentKeys } = require('@/lib/workflow/runKey')
const { scheduleParallel } = require('@/lib/orchestration/scheduler')
const { parseEvaluation, isRetryableError } = require('@/lib/orchestration/evaluator')

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'

async function seedStoredKey(provider, key) {
  await dbFake.__db.collection('api_keys').insertOne({
    userId: USER,
    provider,
    encryptedKey: encrypt(key),
    keyPrefix: key.slice(-4),
    createdAt: new Date(),
  })
}

test('honesty: helper keys fail over across saved providers, agent provider first', async () => {
  // Round 10 (live Alkaram bug): strict helper keys made a nested
  // agent die on its dead OpenRouter key while it answered
  // standalone via Google. Every run now resolves the agent's own
  // provider first, then the owner's other saved Settings keys —
  // failover named in warnings, env keys never substituted.
  await seedStoredKey('google', 'test-google-key-1111')
  await seedStoredKey('openai', 'test-openai-key-2222')
  const keys = await resolveRunAgentKeys(dbFake.__db, USER, { llmProvider: 'google' })
  assert.strictEqual(keys[0].provider, 'google', 'agent provider key must be first')
  assert.ok(
    keys.some((k) => k.provider === 'openai'),
    'other saved providers must follow for failover',
  )
  const noProvider = await resolveRunAgentKeys(dbFake.__db, USER, {})
  assert.ok(noProvider.length >= 2, 'no-provider agent still gets the saved-key walk')
})

test('honesty: scheduler awaits active tasks on timeout, cancels only unstarted', async () => {
  let finished = false
  const result = await scheduleParallel(
    [
      {
        id: 'slow', dependsOnTaskIds: [],
        execute: async () => {
          await new Promise((r) => setTimeout(r, 60))
          finished = true
          return { nodeId: 'slow', ok: true, output: 'done', durationMs: 60 }
        },
      },
      {
        id: 'later', dependsOnTaskIds: ['slow'],
        execute: async () => ({ nodeId: 'later', ok: true, output: 'x', durationMs: 0 }),
      },
    ],
    { maxConcurrentTasks: 1, maxMessagesPerRun: 100, maxRunDurationMs: 10 },
  )
  assert.strictEqual(finished, true, 'active task must settle before return')
  assert.ok(result.cancelled.includes('later'), 'unstarted task is cancelled')
  assert.ok(!result.cancelled.includes('slow'), 'active task is not marked cancelled')
})

test('honesty: parseEvaluation survives null/array JSON', () => {
  for (const text of ['null', '[1,2]', '"x"', 'not json']) {
    const parsed = parseEvaluation(text)
    assert.strictEqual(parsed.unparseable, true, text)
  }
})

test('honesty: accuracy floor — high average with accuracy 0 does not pass', async () => {
  const { evaluateTaskOutput } = require('@/lib/orchestration/evaluator')
  const llmFake = require('../fakes/llm.cjs')
  llmFake.__setText(JSON.stringify({
    accuracy: 0, relevance: 1, completeness: 1, groundedness: 1, feedback: [],
  }))
  const result = await evaluateTaskOutput(USER, 'run-1', 'task-1', null, 'draft', 'input', 0, {})
  assert.strictEqual(result.passed, false)
})

test('honesty: isRetryableError word boundaries (5030 is not 503)', () => {
  assert.strictEqual(isRetryableError('used 5030 tokens'), false)
  assert.strictEqual(isRetryableError('provider (503): overloaded'), true)
  assert.strictEqual(isRetryableError('a timeouts happened'), false)
})

