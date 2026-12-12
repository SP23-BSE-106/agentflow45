/**
 * Critic-completeness tests (eval-fix Lane 1, R1).
 *
 * Mocked, no live provider calls: the phase-3 canned LLM fake answers
 * every completion, so each case scripts the critic's verdict with
 * __setText. Runs standalone AND as part of `npm run test:phase3`
 * (the coordinator registers it in tests/phase3/run.cjs):
 *   node tests/phase3/cases/critic-complete.cjs
 *
 * What is covered (R1 verification):
 * - (a) a run with NO critic agent still gets an evaluation event —
 *   the built-in default critic evaluates (evaluatorAgentId 'system'),
 *   instead of the run silently skipping evaluation.
 * - (b) groundedness fails when the answer cites a source that was
 *   not retrieved — the deterministic citation check overrides a
 *   passing critic verdict; citing a retrieved document passes.
 * - (d) unparseable critic output yields actionable feedback, never
 *   [''] — at the parseEvaluation level and through evaluateTaskOutput.
 *
 * Check (c) — a retried output is evaluated — lives in
 * retries-complete.cjs: it needs a fail-then-succeed provider, which
 * the canned fake cannot script (its ok flag is global), so that file
 * drives the orchestrator through the real LLM module with stubbed
 * fetch, like ffu-failover.cjs.
 *
 * What is NOT covered here, honestly: live provider answers, and the
 * parallel / team paths (out of this lane's file set — see the lane
 * report: executeParallel and runTeamConversation were not touched).
 */
'use strict'

// The crypto secret must be set before any product module loads.
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const { test, run, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const { orchestrate } = require('@/lib/orchestration/orchestrator')
const evaluator = require('@/lib/orchestration/evaluator')

const USER = jwtFake.USER_A_ID

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  const e = { id, source, target }
  if (label) e.label = label
  return e
}

/** trigger → llm → output. */
function simpleGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

async function seedAgent(workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'Critic-complete agent',
    prompt: 'Answer briefly.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId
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

test('critic (a): a run with no critic agent still gets an evaluation event', async () => {
  // No agent with role 'critic' / 'fact_checker' exists for this user
  // — the pre-fix code skipped evaluation here with only a console.warn.
  const agentId = await seedAgent(simpleGraph())
  llmFake.__setText(passingEvaluationJson())
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `run did not complete: ${JSON.stringify(result)}`)
  // Exactly two model calls: the node's answer + the critic's verdict.
  assert.strictEqual(llmFake.__calls().length, 2, `expected answer + critic calls, got ${llmFake.__calls().length}`)
  const events = dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
  assert.ok(events.length >= 1, 'no evaluation.created event was recorded for the run')
  const evaluations = dbFake.__dump('agent_evaluations')
  assert.ok(evaluations.length >= 1, 'no agent_evaluations row was recorded')
  assert.strictEqual(
    evaluations[0].evaluatorAgentId,
    'system',
    `the default critic must record evaluatorAgentId 'system', got ${evaluations[0].evaluatorAgentId}`,
  )
  assert.strictEqual(evaluations[0].passed, true, 'the passing verdict must be recorded as passed')
})

test('critic (b): groundedness fails when the answer cites a source that was not retrieved', async () => {
  // The critic's own verdict says groundedness 0.9 — the deterministic
  // citation check must override it, because the answer cites a
  // document that was never retrieved.
  llmFake.__setText(passingEvaluationJson())
  const sources = [
    { text: 'The refund window is seven days.', similarity: 0.95, documentName: 'Refund Policy' },
  ]
  const result = await evaluator.evaluateTaskOutput(
    USER,
    'run-critic-b',
    'task-critic-b',
    null,
    'The refund window is thirty days. Source: Shipping Guide',
    'What is the refund window?',
    0,
    { sources },
  )
  assert.strictEqual(result.passed, false, 'an invented citation must fail the evaluation')
  assert.ok(result.scores.groundedness <= 0.2, `groundedness must be capped, got ${result.scores.groundedness}`)
  assert.ok(
    result.feedback.some((f) => f.includes('Shipping Guide') && f.includes('not among the retrieved sources')),
    `feedback must name the invented citation, got: ${JSON.stringify(result.feedback)}`,
  )
  assert.strictEqual(result.inconclusive, false, 'an invented citation is a real verdict, not inconclusive')
})

test('critic (b-control): citing a retrieved document passes', async () => {
  llmFake.__setText(passingEvaluationJson())
  const sources = [
    { text: 'The refund window is seven days.', similarity: 0.95, documentName: 'Refund Policy' },
  ]
  const result = await evaluator.evaluateTaskOutput(
    USER,
    'run-critic-b2',
    'task-critic-b2',
    null,
    'The refund window is seven days. Source: Refund Policy',
    'What is the refund window?',
    0,
    { sources },
  )
  assert.strictEqual(result.passed, true, `a real citation must pass: ${JSON.stringify(result)}`)
  assert.strictEqual(result.scores.groundedness, 0.9, 'groundedness must keep the critic score')
})

test('critic (d): parseEvaluation never returns an empty feedback string', async () => {
  // Unparseable output: actionable feedback + the unparseable flag.
  const unparseable = evaluator.parseEvaluation('not json at all, just prose')
  assert.deepStrictEqual(unparseable.feedback, ['Could not parse evaluation output.'])
  assert.strictEqual(unparseable.unparseable, true)
  assert.ok(unparseable.feedback.every((f) => f.trim().length > 0), 'feedback must never be empty')

  // Parsed JSON with no feedback field: feedback is derived from the
  // scores, naming the weak criteria — never [''].
  const noFeedback = evaluator.parseEvaluation(
    JSON.stringify({ accuracy: 0.5, relevance: 0.5, completeness: 0.5, groundedness: 0.5 }),
  )
  assert.strictEqual(noFeedback.unparseable, false)
  assert.ok(noFeedback.feedback.length >= 1, 'missing feedback must be derived, not empty')
  assert.ok(noFeedback.feedback.every((f) => f.trim().length > 0), `derived feedback is empty: ${JSON.stringify(noFeedback.feedback)}`)
  assert.ok(
    noFeedback.feedback[0].includes('accuracy 0.50'),
    `derived feedback must name the weak criteria, got: ${JSON.stringify(noFeedback.feedback)}`,
  )

  // Parsed JSON with an empty feedback array: same derivation.
  const emptyArray = evaluator.parseEvaluation(
    JSON.stringify({ accuracy: 0.9, relevance: 0.9, completeness: 0.9, groundedness: 0.9, feedback: [] }),
  )
  assert.ok(emptyArray.feedback.length >= 1, 'empty feedback array must be derived, not kept empty')
  assert.ok(emptyArray.feedback.every((f) => f.trim().length > 0))

  // Parsed JSON with blank entries only: blanks are dropped, feedback derived.
  const blanks = evaluator.parseEvaluation(
    JSON.stringify({ accuracy: 0.4, relevance: 0.9, completeness: 0.9, groundedness: 0.9, feedback: ['', '   '] }),
  )
  assert.ok(blanks.feedback.length >= 1, 'blank-only feedback must be derived')
  assert.ok(blanks.feedback.every((f) => f.trim().length > 0), `blank feedback survived: ${JSON.stringify(blanks.feedback)}`)
})

test('critic (d): evaluateTaskOutput with no-feedback JSON yields derived feedback, not [\'\']', async () => {
  llmFake.__setText(
    JSON.stringify({ accuracy: 0.4, relevance: 0.4, completeness: 0.4, groundedness: 0.4 }),
  )
  const result = await evaluator.evaluateTaskOutput(
    USER,
    'run-critic-d',
    'task-critic-d',
    null,
    'A short answer.',
    'Answer briefly.',
    0,
  )
  assert.strictEqual(result.passed, false, 'low scores must fail')
  assert.strictEqual(result.inconclusive, false, 'a parsed verdict is conclusive')
  assert.ok(result.feedback.length >= 1, 'feedback must not be empty')
  assert.ok(result.feedback.every((f) => f.trim().length > 0), `feedback holds an empty string: ${JSON.stringify(result.feedback)}`)
})

test('critic (d): unparseable critic output is inconclusive, not a node failure', async () => {
  llmFake.__setText('the critic rambled in prose, no JSON at all')
  const result = await evaluator.evaluateTaskOutput(
    USER,
    'run-critic-d2',
    'task-critic-d2',
    null,
    'A short answer.',
    'Answer briefly.',
    0,
  )
  assert.strictEqual(result.inconclusive, true, 'unparseable output must be inconclusive')
  assert.deepStrictEqual(result.feedback, ['Could not parse evaluation output.'])
})

test('critic (a-control): an inconclusive evaluation does not fail the run', async () => {
  // The critic returns prose (unparseable) — the node output stands
  // and the run completes, instead of the review loop failing it.
  const agentId = await seedAgent(simpleGraph())
  llmFake.__setText('the critic rambled in prose, no JSON at all')
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `an inconclusive critic must not fail the run: ${JSON.stringify(result)}`)
  const evaluations = dbFake.__dump('agent_evaluations')
  assert.ok(evaluations.length >= 1, 'the inconclusive evaluation must still be recorded')
  assert.strictEqual(evaluations[0].inconclusive, true, 'the recorded evaluation must say inconclusive')
})

test('critic (e): a skipped node is never evaluated — its passthrough state is not generated content', async () => {
  // A greet-role LLM node on a non-opening run is skipped: its state is
  // the input echo, not a generated answer. Before the merge guard the
  // critic evaluated that echo (two wasted calls + bogus evaluation
  // events on a support-graph run with skipped greet/suggest nodes).
  const agentId = await seedAgent({
    nodes: [
      node('t', 'Start', 'trigger'),
      node('g', 'Greet', 'llm', { role: 'greet' }),
      node('l', 'AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'g'), edge('e2', 'g', 'l'), edge('e3', 'l', 'o')],
  })
  llmFake.__setText(passingEvaluationJson())
  const result = await orchestrate({
    agentId: agentId.toHexString(),
    input: 'Hello.',
    userId: USER,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `run did not complete: ${JSON.stringify(result)}`)
  // Exactly two model calls: the AI step's answer + its critic verdict.
  // The skipped greet node contributes no call and no evaluation.
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 2, `expected answer + critic calls, got ${calls.length}`)
  assert.ok(!calls.some((c) => llmFake.isCriticCall(c) && (c.prompt ?? '').includes('"hello"')), 'the skipped greet echo must not be evaluated')
  const evaluations = dbFake.__dump('agent_evaluations')
  assert.strictEqual(evaluations.length, 1, `expected exactly one evaluation (the AI step), got ${evaluations.length}`)
  const events = dbFake.__dump('execution_events').filter((e) => e.type === 'evaluation.created')
  assert.strictEqual(events.length, 1, `expected exactly one evaluation.created event, got ${events.length}`)
})

if (require.main === module) {
  run()
}
