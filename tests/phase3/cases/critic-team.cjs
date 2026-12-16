/**
 * Critic-on-team-turns tests (eval-fix R1 follow-up, Lane 2, A10).
 *
 * Mocked, no live provider calls: the per-turn `complete` dep is
 * injected (scripted), and the critic's verdict comes from the
 * phase-3 canned LLM fake (evaluateTaskOutput calls chatCompletion
 * through it). Runs standalone:
 *   node tests/phase3/cases/critic-team.cjs
 * (Registration in tests/phase3/run.cjs is the coordinator's merge
 * task; this file must NOT be registered by the lane.)
 *
 * What is covered (A10 verification):
 * - (a) a transient turn failure retries and then succeeds;
 * - (b) a non-retryable turn failure stops at once (run fails
 *   honestly, exactly one `complete` call for that turn);
 * - (c) a final turn gets an evaluation event recorded
 *   (agent_evaluations + evaluation.created, taskId `turn:<n>`);
 * - (d) a run ending on budget/cap has no evaluation for the missing
 *   turn (message turns are routing, not content, and are never
 *   evaluated).
 *
 * What is NOT covered here, honestly: a stored critic agent (no
 * critic row is seeded — the built-in default critic is what is
 * proven, evaluatorAgentId 'system'); live provider answers; the
 * fallback-model swap (DEFAULT_RETRY_POLICY.fallbackModel is
 * undefined by default, so no swap can fire under the fake).
 */
'use strict'

// The crypto secret must be set before any product module loads.
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const { test, run, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runTeamConversation } = require('@/lib/orchestration/teamLoop')

const USER = jwtFake.USER_A_ID

const TEAM = [
  { id: 'agent-lead', name: 'Lead', role: 'planner' },
  { id: 'agent-research', name: 'Researcher', role: 'researcher' },
]

function memoryPersist() {
  const saved = []
  let n = 0
  return {
    saved,
    persist: async (args) => {
      saved.push(args)
      n += 1
      return { id: `msg-${n}` }
    },
  }
}

function baseDeps(overrides = {}) {
  return {
    persist: memoryPersist().persist,
    readContextText: async () => '',
    recordContribution: async () => {},
    isCancelled: async () => false,
    ...overrides,
  }
}

function passingEvaluationJson() {
  return JSON.stringify({
    accuracy: 0.9,
    relevance: 0.9,
    completeness: 0.9,
    groundedness: 0.9,
    feedback: ['looks good'],
  })
}

function evaluationEvents() {
  return dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
}

test('critic-team (a): a transient turn failure retries and then succeeds', async () => {
  // Turn 1 fails with a 503 (transient detail) — the loop retries
  // once, the turn succeeds, and the retried output is the turn that
  // gets evaluated. The 1s policy backoff makes this case take ~1s.
  let calls = 0
  const result = await runTeamConversation(
    {
      userId: USER,
      workflowId: 'w-critic-team-a',
      workflowRunId: 'run-critic-team-a',
      task: 'Summarise the 2026 figures.',
      team: TEAM,
    },
    baseDeps({
      complete: async () => {
        calls += 1
        if (calls === 1) {
          return {
            ok: false,
            text: '',
            model: null,
            provider: null,
            failures: [{ provider: 'google', status: 503, message: 'The model is overloaded' }],
          }
        }
        return {
          ok: true,
          text: '{"kind":"final","text":"Summary: 42 and 17."}',
          model: 'test-model',
          provider: 'google',
        }
      },
    }),
  )
  assert.strictEqual(calls, 2, `expected one retry then success (2 complete calls), got ${calls}`)
  assert.strictEqual(result.status, 'completed', `run did not complete after retry: ${JSON.stringify(result)}`)
  assert.strictEqual(result.finalText, 'Summary: 42 and 17.', 'the retried turn must be the run answer')
  assert.strictEqual(result.exchanges, 1, 'the retry must not count as a second exchange')
})

test('critic-team (b): a non-retryable turn failure stops at once', async () => {
  // A 400 naming an invalid key is not retryable (A8: the detail
  // decides) — the run fails honestly after exactly one attempt.
  let calls = 0
  const result = await runTeamConversation(
    {
      userId: USER,
      workflowId: 'w-critic-team-b',
      workflowRunId: 'run-critic-team-b',
      task: 'Summarise the 2026 figures.',
      team: TEAM,
    },
    baseDeps({
      complete: async () => {
        calls += 1
        return {
          ok: false,
          text: '',
          model: null,
          provider: null,
          failures: [{ provider: 'google', status: 400, message: 'API key not valid. Please pass a valid API key.' }],
        }
      },
    }),
  )
  assert.strictEqual(calls, 1, `a non-retryable failure must not be retried, got ${calls} complete calls`)
  assert.strictEqual(result.status, 'failed', `run must fail honestly: ${JSON.stringify(result)}`)
  assert.ok(
    (result.failureDetail ?? '').includes('API key not valid'),
    `the failure detail must name the provider error, got: ${JSON.stringify(result)}`,
  )
  assert.strictEqual(result.exchanges, 1, 'the failed turn still counts as one exchange')
  assert.strictEqual(evaluationEvents().length, 0, 'a turn that never produced text must never be evaluated')
  assert.strictEqual(dbFake.__dump('agent_evaluations').length, 0, 'no evaluation row may exist for the failed turn')
})

test('critic-team (c): a final turn gets an evaluation event recorded', async () => {
  // No critic agent exists for this user — the built-in default
  // critic evaluates (evaluatorAgentId 'system'), advisory: the run
  // still completes.
  llmFake.__setText(passingEvaluationJson())
  const result = await runTeamConversation(
    {
      userId: USER,
      workflowId: 'w-critic-team-c',
      workflowRunId: 'run-critic-team-c',
      task: 'Summarise the 2026 figures.',
      team: TEAM,
    },
    baseDeps({
      complete: async () => ({
        ok: true,
        text: '{"kind":"final","text":"Summary: 42 and 17."}',
        model: 'test-model',
        provider: 'test-provider',
      }),
    }),
  )
  assert.strictEqual(result.status, 'completed', `run did not complete: ${JSON.stringify(result)}`)
  // Exactly one model call, and it is the critic's — the turn itself
  // ran through the injected `complete` dep, not the LLM fake.
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 1, `expected exactly one LLM call (the critic), got ${calls.length}`)
  assert.ok(llmFake.isCriticCall(calls[0]), 'the one LLM call must be the critic call')
  const events = evaluationEvents()
  assert.strictEqual(events.length, 1, `expected exactly one evaluation.created event, got ${events.length}`)
  assert.strictEqual(events[0].taskId, 'turn:1', `the evaluation must be tagged turn:1, got ${events[0].taskId}`)
  assert.strictEqual(events[0].workflowRunId, 'run-critic-team-c', 'the event must carry the run id')
  const evaluations = dbFake.__dump('agent_evaluations')
  assert.strictEqual(evaluations.length, 1, `expected exactly one agent_evaluations row, got ${evaluations.length}`)
  assert.strictEqual(evaluations[0].targetTaskId, 'turn:1', 'the evaluation row must target turn:1')
  assert.strictEqual(evaluations[0].evaluatorAgentId, 'system', `the default critic must record 'system', got ${evaluations[0].evaluatorAgentId}`)
  assert.strictEqual(evaluations[0].passed, true, 'the passing verdict must be recorded as passed')
})

test('critic-team (d): a run ending on the cap has no evaluation for the missing turn', async () => {
  // The only turn is a message (inter-agent routing, not content) —
  // the cap then ends the run before any final turn exists, so
  // nothing is evaluated.
  llmFake.__setText(passingEvaluationJson())
  let calls = 0
  const result = await runTeamConversation(
    {
      userId: USER,
      workflowId: 'w-critic-team-d',
      workflowRunId: 'run-critic-team-d',
      task: 'Summarise the 2026 figures.',
      team: TEAM,
      maxExchanges: 1,
    },
    baseDeps({
      complete: async () => {
        calls += 1
        return {
          ok: true,
          text: '{"kind":"message","to":"Researcher","text":"What are the 2026 figures?","requiresResponse":false}',
          model: 'test-model',
          provider: 'test-provider',
        }
      },
    }),
  )
  assert.strictEqual(calls, 1, `expected exactly one turn before the cap, got ${calls}`)
  assert.strictEqual(result.status, 'cap-exceeded', `run must end on the cap: ${JSON.stringify(result)}`)
  assert.strictEqual(result.exchanges, 1, 'exactly one exchange must have happened')
  assert.strictEqual(evaluationEvents().length, 0, 'a message turn must never be evaluated')
  assert.strictEqual(dbFake.__dump('agent_evaluations').length, 0, 'no evaluation row may exist without a final turn')
})

if (require.main === module) {
  run()
}
