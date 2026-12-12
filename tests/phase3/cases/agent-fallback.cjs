/**
 * Agent-call graceful fallback tests (five-gaps Item 5, Lane 5).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - Pure helpers (agentCall.ts): the no-key detector is narrow — only
 *   an all-no-key failure list / attempt list counts; a mixed list, a
 *   generic provider failure, and a missing callee do not. The fallback
 *   text names the callee and states the key is missing. The depth cap
 *   (2) and self-call refusal are re-pinned untouched.
 * - Orchestrator path (orchestrator.ts runNodeExecution): a caller run
 *   whose callee has no key COMPLETES with the honest no-key text as
 *   the step output (the stored ask step is ok and carries it); the
 *   callee's own child run still fails honestly. A missing callee
 *   still fails the run — the fallback is narrowly scoped to no-key.
 * - Chat path (teamLoop.ts): a turn whose agent has no key ends the
 *   chat honestly — status failed with a note naming the speaker and
 *   the missing key, the no-key message IN the transcript, and that
 *   entry persisted through the bus. A generic (non-no-key) turn
 *   failure and a mixed failure list keep the old generic behaviour
 *   exactly: no transcript entry, nothing persisted.
 *
 * - RunWorkflow path (nodeRunner runExecuteWorkflowNode /
 *   itemExecutor defaultSubWorkflowRunner, Lane 5b under contract
 *   amendment A3): the same fallback through the runWorkflow entry,
 *   the legacy string executor, the single-node dispatcher, and the
 *   item executor — a keyless callee returns the honest no-key text
 *   and the caller run succeeds. The scratch pre-case that proved
 *   this path failed before the fix stays as evidence only in
 *   agent-fallback-precase.cjs (never registered, deleted at merge).
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/agent-fallback.cjs')
 * No tsconfig.json change is needed: the case file requires only
 * modules already in tests/phase3/tsconfig.json's include list
 * (agentCall.ts rides in as an import of orchestrator / teamLoop).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const llmFake = require('../fakes/llm.cjs')
const {
  checkAgentCallAllowed,
  MAX_AGENT_CALL_DEPTH,
  isNoKeyFailure,
  isNoKeyFailureText,
  buildNoKeyFallbackText,
  noKeyFallbackForFailedStep,
} = require('@/lib/workflow/agentCall')
const { orchestrate } = require('@/lib/orchestration/orchestrator')
const { runTeamConversation } = require('@/lib/orchestration/teamLoop')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { executeWorkflow } = require('@/lib/workflow/executor')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { itemFromText, itemsToText } = require('@/lib/nodes/items')

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

/** B's graph: trigger → answer LLM → output (a whole agent, not one turn). */
function agentGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

/** A's graph: trigger → ask B → output. */
function callerGraph(calleeId) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: calleeId }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
}

async function seedAgent(name, workflow) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name,
    prompt: `You are ${name}.`,
    systemPrompt: `You are ${name}.`,
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

async function runRowFor(agentId) {
  return dbFake.__db.collection('workflow_runs').findOne({ userId: USER, agentId })
}

// ── Pure helpers ───────────────────────────────────────────────────────

test('fallback: isNoKeyFailure only counts an all-no-key failure list', () => {
  const noKey = [{ provider: 'test-provider', message: 'API key is not configured.' }]
  assert.strictEqual(isNoKeyFailure(noKey), true)
  assert.strictEqual(
    isNoKeyFailure([
      { provider: 'a', message: 'API key is not configured.' },
      { provider: 'b', message: 'API key is not configured.' },
    ]),
    true,
  )
  // Mixed: one keyless provider + one real provider error — the callee
  // HAD a key, so this is not a no-key failure.
  assert.strictEqual(
    isNoKeyFailure([
      { provider: 'a', message: 'API key is not configured.' },
      { provider: 'b', message: 'HTTP 500 from provider.' },
    ]),
    false,
  )
  assert.strictEqual(isNoKeyFailure([{ provider: 'a', message: 'HTTP 500 from provider.' }]), false)
  assert.strictEqual(isNoKeyFailure([]), false)
  assert.strictEqual(isNoKeyFailure(undefined), false)
})

test('fallback: isNoKeyFailureText reads the composed attempt list, not any mention', () => {
  // The exact composed error a keyless callee produces through runWorkflow.
  assert.strictEqual(
    isNoKeyFailureText(
      "Billing Agent could not answer: The 'Answer Writer' step failed: " +
        'No inference provider answered: test-provider: API key is not configured.',
    ),
    true,
  )
  // The bare evaluator-style form (message-only attempt list).
  assert.strictEqual(
    isNoKeyFailureText('No inference provider answered: API key is not configured.'),
    true,
  )
  // A generic provider failure is not a no-key failure.
  assert.strictEqual(
    isNoKeyFailureText('No inference provider answered: openai (429): rate limited.'),
    false,
  )
  // Mixed attempts: one keyless, one failed some other way.
  assert.strictEqual(
    isNoKeyFailureText(
      'No inference provider answered: test-provider: API key is not configured.; openai: HTTP 500.',
    ),
    false,
  )
  // Other honest failures never match.
  assert.strictEqual(isNoKeyFailureText('Could not ask agent abc: Agent not found'), false)
  assert.strictEqual(isNoKeyFailureText('An agent cannot ask itself.'), false)
  assert.strictEqual(isNoKeyFailureText(undefined), false)
  assert.strictEqual(isNoKeyFailureText(''), false)
})

test('fallback: the fallback text names the callee and states the key is missing', () => {
  const text = buildNoKeyFallbackText('Billing Agent')
  assert.ok(text.includes('Billing Agent'), `text: ${text}`)
  assert.ok(/no provider key is set/i.test(text), `text: ${text}`)
  assert.ok(!text.includes('*'), 'plain words, no markdown')
  assert.ok(buildNoKeyFallbackText('', 'abc123').includes('abc123'), 'an unnamed callee is named by id')
  assert.ok(buildNoKeyFallbackText('').startsWith('The agent'), 'no name and no id still reads honestly')
})

test('fallback: noKeyFallbackForFailedStep returns text only for no-key, naming askedAgent first', () => {
  const text = noKeyFallbackForFailedStep({
    error:
      "Billing Agent could not answer: The 'Answer Writer' step failed: " +
      'No inference provider answered: test-provider: API key is not configured.',
    askedAgent: { agentId: 'b-id', agentName: 'Billing Agent', runId: 'r-id' },
    calleeId: 'b-id',
  })
  assert.ok(text && text.includes('Billing Agent'), `text: ${text}`)
  assert.strictEqual(
    noKeyFallbackForFailedStep({
      error: 'Billing Agent could not answer: something else broke.',
      askedAgent: { agentId: 'b-id', agentName: 'Billing Agent', runId: 'r-id' },
    }),
    null,
  )
  // Without askedAgent the callee id from the node config names the agent.
  const byId = noKeyFallbackForFailedStep({
    error: 'No inference provider answered: API key is not configured.',
    calleeId: 'b-id',
  })
  assert.ok(byId && byId.includes('b-id'), `text: ${byId}`)
})

// ── Guard pins, untouched ──────────────────────────────────────────────

test('fallback: depth cap stays 2 and self-call stays refused', () => {
  assert.strictEqual(MAX_AGENT_CALL_DEPTH, 2)
  assert.deepStrictEqual(checkAgentCallAllowed('agent-a', 'agent-b', 0), { ok: true })
  assert.deepStrictEqual(checkAgentCallAllowed('agent-a', 'agent-b', 1), { ok: true })
  const refused = checkAgentCallAllowed('agent-a', 'agent-b', 2)
  assert.strictEqual(refused.ok, false)
  assert.ok(refused.error.includes('past the limit of 2'), `error: ${refused.error}`)
  assert.deepStrictEqual(checkAgentCallAllowed('agent-a', 'agent-a', 0), {
    ok: false,
    error: 'An agent cannot ask itself.',
  })
})

// ── Orchestrator path ──────────────────────────────────────────────────

test('fallback: orchestrate sequential — keyless B, caller run completes with the no-key text', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setOk(false)
  const result = await orchestrate({
    agentId: aId,
    input: 'What is your refund policy?',
    userId: USER,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'completed', `orchestrated run did not complete: ${JSON.stringify(result)}`)
  assert.strictEqual(result.tasksFailed, 0, `tasks failed: ${JSON.stringify(result)}`)
  const outputText = typeof result.output === 'string' ? result.output : JSON.stringify(result.output)
  assert.ok(outputText.includes('Billing Agent'), `output must name B: ${outputText}`)
  assert.ok(/no provider key is set/i.test(outputText), `output must state the key is missing: ${outputText}`)
  // The stored run row: completed, and the ask step is ok carrying the text.
  const row = await runRowFor(aId)
  assert.ok(row, 'no run row for the caller')
  assert.strictEqual(row.status, 'completed', `row status is not completed: ${row.status}`)
  const askStep = (row.steps ?? []).find((s) => s.name === 'Ask Billing Agent')
  assert.ok(askStep, `run steps must carry the ask step: ${JSON.stringify(row.steps)}`)
  assert.strictEqual(askStep.status, 'ok', `ask step must be ok: ${JSON.stringify(askStep)}`)
  assert.ok(askStep.summary.includes('Billing Agent'), `ask step summary must name B: ${askStep.summary}`)
  assert.ok(/no provider key is set/i.test(askStep.summary), `ask step summary must state the key is missing: ${askStep.summary}`)
  // The callee's own child run still fails honestly — only the CALLER continues.
  const childRow = await runRowFor(bId)
  assert.ok(childRow, 'no child run row for B')
  assert.strictEqual(childRow.status, 'failed', `B's own run must still fail: ${childRow.status}`)
})

test('fallback: orchestrate sequential — a missing callee still fails the run (narrow scope)', async () => {
  const missingId = new ObjectId().toHexString()
  const aId = await seedAgent('Asking Agent', callerGraph(missingId))
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await orchestrate({
    agentId: aId,
    input: 'What is your refund policy?',
    userId: USER,
    mode: 'sequential',
  })
  assert.strictEqual(result.status, 'failed', `a missing callee must still fail the run: ${JSON.stringify(result)}`)
  const outputText = JSON.stringify(result.output)
  assert.ok(outputText.includes(missingId), `error must name the missing callee: ${outputText}`)
  assert.ok(outputText.includes('Agent not found'), `error: ${outputText}`)
  assert.ok(!/no provider key is set/i.test(outputText), `a missing callee must not get the no-key text: ${outputText}`)
})

// ── RunWorkflow path (Lane 5b, A3) ────────────────────────────────────
// The four tests Lane 5's pre-case proved failing on this path
// (nodeRunner runExecuteWorkflowNode / itemExecutor
// defaultSubWorkflowRunner), now proper cases. Each asserts the same
// desired behaviour the pre-case asserted — the caller run succeeds
// with the honest no-key text — so a regression here fails loudly.

test('fallback: runWorkflowNode — keyless B returns an honest no-key result, caller continues', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  llmFake.__setOk(false)
  const result = await runWorkflowNode({
    node: node('x', 'Ask Billing Agent', 'executeWorkflow', { workflowId: bId }),
    agent: { _id: 'agent-a', name: 'Asking Agent' },
    userId: USER,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true, `caller step failed instead of falling back: ${result.error}`)
  assert.ok(result.state.includes('Billing Agent'), `fallback must name B: ${result.state}`)
  assert.ok(/no .*key/i.test(result.state), `fallback must state the key is missing: ${result.state}`)
  assert.ok(result.askedAgent, 'the fallback step must still link the child run')
})

test('fallback: executeWorkflow (legacy) — keyless B, caller run succeeds with the no-key text as output', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setOk(false)
  const result = await executeWorkflow(
    callerGraph(bId),
    'What is your refund policy?',
    USER,
    { agent: { _id: aId, name: 'Asking Agent' } },
  )
  assert.ok(result.output.includes('Billing Agent'), `output must name B: ${result.output}`)
  assert.ok(/no .*key/i.test(result.output), `output must state the key is missing: ${result.output}`)
  const step = result.trace.find((s) => s.name === 'Ask Billing Agent')
  assert.ok(step, 'trace must carry the ask step')
  assert.strictEqual(step.ok, true, `trace step must be ok: ${step.summary}`)
  assert.ok(step.askedAgent, 'the trace step must carry askedAgent')
})

test('fallback: runWorkflow entry — keyless B, caller run succeeds', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setOk(false)
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: aId,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true, `caller run failed: ${result.error}`)
  assert.ok(result.output.includes('Billing Agent'), `output must name B: ${result.output}`)
  assert.ok(/no .*key/i.test(result.output), `output must state the key is missing: ${result.output}`)
})

test('fallback: executeWorkflowItems — keyless B, caller run succeeds with the no-key text', async () => {
  const bId = await seedAgent('Billing Agent', agentGraph())
  const aId = await seedAgent('Asking Agent', callerGraph(bId))
  llmFake.__setOk(false)
  const result = await executeWorkflowItems(
    callerGraph(bId),
    [itemFromText('What is your refund policy?')],
    { userId: USER, agentId: aId, workflowId: aId, agent: { _id: aId, name: 'Asking Agent' } },
  )
  assert.strictEqual(result.status, 'success', `item run failed: ${JSON.stringify(result.nodeResults.map((r) => r.error))}`)
  assert.ok(itemsToText(result.output).includes('Billing Agent'), `output must name B: ${itemsToText(result.output)}`)
  assert.ok(/no .*key/i.test(itemsToText(result.output)), `output must state the key is missing: ${itemsToText(result.output)}`)
  const step = result.nodeResults.find((r) => r.nodeId === 'x')
  assert.ok(step && step.ok, 'the executeWorkflow node result must be ok')
  assert.ok(step.askedAgent, 'the node result must carry askedAgent')
})

// ── Chat path (team loop) ──────────────────────────────────────────────

test('fallback: team loop — a keyless speaker ends the chat honestly with the no-key message in the transcript', async () => {
  const leadId = await seedAgent('Rae Researcher', agentGraph())
  llmFake.__setOk(false)
  const persisted = []
  const result = await runTeamConversation(
    {
      userId: USER,
      workflowId: 'wf-fallback-team-1',
      workflowRunId: 'run-fallback-team-1',
      task: 'Write the summary.',
      team: [{ id: String(leadId), name: 'Rae Researcher', role: 'researcher', maxTokenBudget: 512 }],
    },
    {
      persist: async (args) => {
        persisted.push(args)
        return { id: `msg-${persisted.length}` }
      },
      readContextText: async () => '',
      recordContribution: async () => undefined,
    },
  )
  assert.strictEqual(result.status, 'failed', `chat must end failed, not hang or crash: ${result.status}`)
  assert.ok(result.note.includes('Rae Researcher'), `note must name the speaker: ${result.note}`)
  assert.ok(/no provider key is set/i.test(result.note), `note must state the key is missing: ${result.note}`)
  assert.strictEqual(result.transcript.length, 1, `transcript must hold the no-key entry: ${JSON.stringify(result.transcript)}`)
  assert.strictEqual(result.transcript[0].kind, 'final')
  assert.ok(result.transcript[0].text.includes('Rae Researcher'), `transcript entry must name the speaker: ${result.transcript[0].text}`)
  assert.ok(/no provider key is set/i.test(result.transcript[0].text), `transcript entry must state the key is missing: ${result.transcript[0].text}`)
  assert.strictEqual(result.exchanges, 1, 'the failed turn still counts as one exchange')
  assert.strictEqual(persisted.length, 1, 'the no-key transcript entry must be persisted through the bus')
  assert.strictEqual(persisted[0].type, 'result')
  assert.ok(persisted[0].text.includes('Rae Researcher'), `persisted message must name the speaker: ${persisted[0].text}`)
})

test('fallback: team loop — a generic turn failure keeps the old behaviour exactly', async () => {
  const leadId = await seedAgent('Rae Researcher', agentGraph())
  const persisted = []
  const result = await runTeamConversation(
    {
      userId: USER,
      workflowId: 'wf-fallback-team-2',
      workflowRunId: 'run-fallback-team-2',
      task: 'Write the summary.',
      team: [{ id: String(leadId), name: 'Rae Researcher', role: 'researcher', maxTokenBudget: 512 }],
    },
    {
      complete: async () => ({
        ok: false,
        text: '',
        model: null,
        provider: null,
        failures: [{ provider: 'test-provider', message: 'HTTP 500 from provider.' }],
      }),
      persist: async (args) => {
        persisted.push(args)
        return { id: `msg-${persisted.length}` }
      },
      readContextText: async () => '',
      recordContribution: async () => undefined,
    },
  )
  assert.strictEqual(result.status, 'failed')
  assert.ok(
    result.note.includes('no inference provider answered this turn'),
    `generic note must be unchanged: ${result.note}`,
  )
  assert.ok(!result.note.includes('Rae Researcher'), `generic note must not name anyone: ${result.note}`)
  assert.strictEqual(result.transcript.length, 0, 'a generic failure adds no transcript entry')
  assert.strictEqual(persisted.length, 0, 'a generic failure persists nothing')
})

test('fallback: team loop — a mixed failure list keeps the old behaviour exactly', async () => {
  const leadId = await seedAgent('Rae Researcher', agentGraph())
  const persisted = []
  const result = await runTeamConversation(
    {
      userId: USER,
      workflowId: 'wf-fallback-team-3',
      workflowRunId: 'run-fallback-team-3',
      task: 'Write the summary.',
      team: [{ id: String(leadId), name: 'Rae Researcher', role: 'researcher', maxTokenBudget: 512 }],
    },
    {
      complete: async () => ({
        ok: false,
        text: '',
        model: null,
        provider: null,
        failures: [
          { provider: 'a', message: 'API key is not configured.' },
          { provider: 'b', message: 'HTTP 500 from provider.' },
        ],
      }),
      persist: async (args) => {
        persisted.push(args)
        return { id: `msg-${persisted.length}` }
      },
      readContextText: async () => '',
      recordContribution: async () => undefined,
    },
  )
  assert.strictEqual(result.status, 'failed')
  assert.ok(
    result.note.includes('no inference provider answered this turn'),
    `mixed-failure note must stay generic: ${result.note}`,
  )
  assert.strictEqual(result.transcript.length, 0, 'a mixed failure adds no transcript entry')
  assert.strictEqual(persisted.length, 0, 'a mixed failure persists nothing')
})
