/**
 * Agent-to-agent chat-engine tests (Job 3, Phase 2 — Lane E: C1–C7, J1–J4).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered (all with fakes, never a live LLM/DB):
 * - Done detection (C3): a message turn continues, a final turn ends
 *   the chat; unparsable output is a final answer, never a fabricated
 *   message.
 * - Turn shape (J1): every per-turn call carries agentCall {depth: 1,
 *   parentRunId: <chat run id>}, the transcript threads in as history
 *   turns, and the turn-format instructions + partner roster ride with
 *   the turn input — never a rewritten systemPrompt.
 * - Caps (C2/J4): a chat rigged never to finish hits the turn cap and
 *   ends cap-exceeded with the transcript and run steps preserved.
 * - Non-member (C3/team rails): a message to an agent outside the chat
 *   fails honestly and sends nothing.
 * - Ownership (J3): unknown / deleted / other-user second agent throws
 *   'Agent not found' with no name leak and no run row; a chat with
 *   itself is refused.
 * - Quota safety (C7): a provider 429 mid-chat stops the chat honestly
 *   (rateLimited, plain-words note), transcript preserved, no retry.
 * - Real whole-graph path (J1, no runTurn fake): light graphs run
 *   through runWorkflow under the fakes; the transcript persists on the
 *   real agent_messages bus with parentMessageId threading, the run row
 *   carries one type-'team' step per turn, and each turn's child row
 *   links back with parentRunId == the chat run id. A nested ask
 *   inside a speaker's graph runs at depth 2 (a third agent's row
 *   links to the speaker's turn row).
 * - Wiring: `orchestrate` mode 'chat' runs the chat and maps the result
 *   onto the orchestration shape; the schema accepts mode 'chat' with
 *   secondAgentId / maxExchanges / timeBudgetMs and still rejects the
 *   old modes' shapes the same way.
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/agent-to-agent-chat-engine.cjs')
 * No tsconfig.json change is needed: the case file requires only
 * modules already in tests/phase3/tsconfig.json's include list
 * (agentChat.ts rides in as an import of orchestrator.ts, which is
 * included; runWorkflow / teamLoop / teamTurn ride in the same way).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const llmFake = require('../fakes/llm.cjs')
const { runAgentChat, parseChatSpeakerId } = require('@/lib/orchestration/agentChat')
const { orchestrate } = require('@/lib/orchestration/orchestrator')
const { orchestrationRequestSchema } = require('@/lib/validation/orchestrationSchemas')

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const USER2 = 'bbbbbbbbbbbbbbbbbbbbbbbb'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

/** A light whole agent: trigger → answer LLM → output. */
function lightGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

/** A speaker whose graph asks a third agent (nested call, depth 2). */
function askGraph(targetId) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('x', 'Ask agent', 'executeWorkflow', { workflowId: targetId }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'x'), edge('e2', 'x', 'o')],
  }
}

async function seedAgent(name, workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: extra.userId || USER,
    name,
    prompt: `You are ${name}.`,
    systemPrompt: `You are ${name}.`,
    role: extra.role || 'custom',
    status: 'draft',
    workflow: workflow === undefined ? lightGraph() : workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId.toHexString()
}

async function chatRow(runId) {
  return dbFake.__db.collection('workflow_runs').findOne({ _id: new ObjectId(runId) })
}

/** Scripted whole-graph turns: each call records its args, then returns
 * the next scripted result (a final scripted result repeats). */
function scriptedTurns(script) {
  const calls = []
  let i = 0
  const runTurn = async (args) => {
    calls.push({
      agentId: args.agentId,
      input: args.input,
      history: args.history.map((h) => ({ ...h })),
      chatRunId: args.chatRunId,
      agentCall: { ...args.agentCall },
      hasAgentKey: args.agentKey !== undefined,
      hasSystemPrompt: 'systemPrompt' in args,
    })
    const step = script[Math.min(i, script.length - 1)]
    i += 1
    return {
      ok: step.ok !== false,
      output: step.output ?? '',
      error: step.error,
      failures: step.failures,
      trace: step.trace ?? [{ nodeId: 'l', name: 'Answer', type: 'llm', ok: true, durationMs: 100, summary: 'answered' }],
      runId: `child-run-${calls.length}`,
      provider: 'test-provider',
      model: 'test-model',
    }
  }
  return { calls, runTurn }
}

/** Recording persist fake (the message bus seam): ids msg-1, msg-2, … */
function recordingPersist() {
  const messages = []
  const persist = async (args) => {
    const id = `msg-${messages.length + 1}`
    messages.push({ _id: id, ...args })
    return { id }
  }
  return { messages, persist }
}

const FINAL_14 = JSON.stringify({ kind: 'final', text: 'The refund window is 14 days.' })
const MESSAGE_TO_B = (to) => JSON.stringify({ kind: 'message', to, text: 'What is the refund window?', requiresResponse: true })
// A message that does not require a reply: the recipient speaks next,
// and its final ends the chat instead of returning control to the asker
// (the pending-question stack only returns control when a question is
// owed an answer).
const MESSAGE_TO_B_NOREPLY = (to) => JSON.stringify({ kind: 'message', to, text: 'What is the refund window?', requiresResponse: false })

// ── Done detection (C3) ──────────────────────────────────────────────

test('chat: a message turn continues, a final turn ends the chat', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  const { calls, runTurn } = scriptedTurns([
    { output: MESSAGE_TO_B_NOREPLY('Billing Agent') },
    { output: FINAL_14 },
  ])
  const { messages, persist } = recordingPersist()
  const result = await runAgentChat(
    { userId: USER, agentIds: [aId, bId], task: 'Agree the refund window.' },
    { runTurn, persist },
  )
  assert.strictEqual(result.status, 'completed', `status=${result.status} note=${result.note || ''}`)
  assert.strictEqual(result.finalText, 'The refund window is 14 days.')
  assert.strictEqual(result.exchanges, 2)
  assert.strictEqual(result.transcript.length, 2)
  assert.strictEqual(result.transcript[0].kind, 'message')
  assert.strictEqual(result.transcript[0].fromAgentId, aId)
  assert.strictEqual(result.transcript[0].toAgentId, bId)
  assert.strictEqual(result.transcript[1].kind, 'final')
  assert.strictEqual(result.transcript[1].fromAgentId, bId)
  // Turns alternate speakers, lead first.
  assert.strictEqual(result.turnCalls.length, 2)
  assert.strictEqual(result.turnCalls[0].agentId, aId)
  assert.strictEqual(result.turnCalls[1].agentId, bId)
  assert.strictEqual(calls.length, 2)
  // The message was persisted with threading: B's final answers the
  // lead's question, so its parent is the lead's message.
  assert.strictEqual(messages.length, 2)
  assert.strictEqual(messages[1].parentMessageId, 'msg-1')
  assert.strictEqual(result.transcript[1].messageId, 'msg-2')
  // llmCalls counts the trace-visible llm steps (1 per scripted turn).
  assert.strictEqual(result.llmCalls, 2)
})

test('chat: unparsable output is a final answer, never a fabricated message', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  const plain = 'The refund window is 14 days, in plain words.'
  const { runTurn } = scriptedTurns([{ output: plain }])
  const result = await runAgentChat(
    { userId: USER, agentIds: [aId, bId], task: 'Agree the refund window.' },
    { runTurn, persist: recordingPersist().persist },
  )
  assert.strictEqual(result.status, 'completed')
  assert.strictEqual(result.finalText, plain)
  assert.strictEqual(result.exchanges, 1)
  assert.strictEqual(result.transcript.length, 1)
  assert.strictEqual(result.transcript[0].kind, 'final')
})

// ── Turn shape (J1) ──────────────────────────────────────────────────

test('chat: every turn carries agentCall depth 1 + the chat run id, and history threads the transcript', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  const { calls, runTurn } = scriptedTurns([
    { output: MESSAGE_TO_B_NOREPLY('Billing Agent') },
    { output: FINAL_14 },
  ])
  const result = await runAgentChat(
    { userId: USER, agentIds: [aId, bId], task: 'Agree the refund window.' },
    { runTurn, persist: recordingPersist().persist },
  )
  assert.strictEqual(result.status, 'completed')
  assert.strictEqual(calls.length, 2)
  for (const call of calls) {
    assert.deepStrictEqual(call.agentCall, { depth: 1, parentRunId: result.runId },
      `turn call agentCall: ${JSON.stringify(call.agentCall)}`)
    assert.strictEqual(call.chatRunId, result.runId)
  }
  // First turn: no history yet. Second turn: the lead's turn is there
  // as a 'user' turn for B (roles are relative to the speaker).
  assert.deepStrictEqual(calls[0].history, [])
  assert.strictEqual(calls[1].history.length, 1)
  assert.strictEqual(calls[1].history[0].role, 'user')
  assert.ok(calls[1].history[0].text.includes('What is the refund window?'),
    `history: ${JSON.stringify(calls[1].history)}`)
  // The turn input carries the transcript, the frozen format
  // instructions, and the partner roster — and no systemPrompt rides
  // along (the speaker's systemPrompt is never rewritten).
  for (const call of calls) {
    assert.ok(call.input.includes('Reply with JSON ONLY'),
      `turn input must carry the format instructions: ${call.input.slice(0, 200)}`)
    assert.ok(call.input.includes('What is the refund window?') || call.input.includes('Agree the refund window.'),
      'turn input must carry the task/transcript')
    assert.strictEqual(call.hasSystemPrompt, false, 'a turn must never carry a rewritten systemPrompt')
  }
  assert.ok(calls[0].input.includes(bId), 'the lead turn input must name the partner by id')
  assert.ok(calls[1].input.includes(aId), 'the second turn input must name the partner by id')
})

test('chat: the speaker is parsed from the team roster marker, never guessed', () => {
  assert.strictEqual(
    parseChatSpeakerId('You are Lead Agent (role: custom). Your teammates on this job are:\n- Lead Agent (id: aaa111, role: custom) — you\n- Billing Agent (id: bbb222)'),
    'aaa111',
  )
  assert.strictEqual(parseChatSpeakerId('no roster marker here'), null)
  assert.strictEqual(parseChatSpeakerId(''), null)
})

// ── Caps (C2/J4) ─────────────────────────────────────────────────────

test('chat: a chat rigged never to finish hits the cap and ends cap-exceeded with the transcript preserved', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  // Every turn messages the other agent and waits — the chat can never
  // finish on its own. The loop picks the speaker; the script answers
  // with a message to the OTHER agent each time (resolved by name).
  const { calls, runTurn } = scriptedTurns([
    { output: MESSAGE_TO_B('Billing Agent') },
    { output: MESSAGE_TO_B('Lead Agent') },
  ])
  const result = await runAgentChat(
    { userId: USER, agentIds: [aId, bId], task: 'Never finish.', maxExchanges: 2 },
    { runTurn, persist: recordingPersist().persist },
  )
  assert.strictEqual(result.status, 'cap-exceeded', `status=${result.status}`)
  assert.ok((result.note || '').includes('cap of 2 exchange(s)'), `note: ${result.note}`)
  assert.strictEqual(result.exchanges, 2)
  assert.strictEqual(result.transcript.length, 2, 'the transcript must be preserved on a cap hit')
  assert.strictEqual(calls.length, 2, 'no turn may run past the cap')
  // The run row carries the same story: stored 'failed' (the
  // orchestrator's mapping for a non-completed run), one type-'team'
  // step per turn, and the cap status inside the output.
  const row = await chatRow(result.runId)
  assert.ok(row, 'the chat run row must exist')
  assert.strictEqual(row.status, 'failed')
  assert.strictEqual(row.mode, 'chat')
  assert.strictEqual(row.steps.length, 2, `steps: ${JSON.stringify(row.steps)}`)
  assert.ok(row.steps.every((s) => s.type === 'team'), `step types: ${row.steps.map((s) => s.type).join(',')}`)
  assert.strictEqual(row.output.status, 'cap-exceeded')
  assert.strictEqual(row.output.transcript.length, 2)
  assert.strictEqual(result.steps.length, 2)
  assert.strictEqual(result.steps[0].type, 'team')
})

// ── Non-member message ───────────────────────────────────────────────

test('chat: a message to a non-member fails honestly and sends nothing', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  const { calls, runTurn } = scriptedTurns([
    { output: MESSAGE_TO_B('Ghost Agent') },
  ])
  const { messages, persist } = recordingPersist()
  const result = await runAgentChat(
    { userId: USER, agentIds: [aId, bId], task: 'Agree the refund window.' },
    { runTurn, persist },
  )
  assert.strictEqual(result.status, 'failed')
  assert.ok((result.note || '').includes('Ghost Agent'), `note: ${result.note}`)
  assert.ok((result.note || '').includes('no agent with that id, name, or role is on this team'), `note: ${result.note}`)
  assert.strictEqual(messages.length, 0, 'the message to a non-member must not be sent')
  assert.strictEqual(result.messagesCreated, 0)
  assert.strictEqual(result.transcript.length, 0, 'no transcript entry for an unsent message')
  assert.strictEqual(calls.length, 1)
})

// ── Ownership (J3) ───────────────────────────────────────────────────

test('chat: unknown second agent throws Agent not found and creates no run row', async () => {
  const aId = await seedAgent('Lead Agent')
  const missingId = new ObjectId().toHexString()
  await assert.rejects(
    runAgentChat({ userId: USER, agentIds: [aId, missingId], task: 'Agree the refund window.' }),
    /Agent not found/,
  )
  const rows = await dbFake.__db.collection('workflow_runs').find({}).toArray()
  assert.strictEqual(rows.length, 0, 'an ownership failure must not create a run row')
})

test('chat: another user\'s agent throws without leaking its name', async () => {
  const aId = await seedAgent('Lead Agent')
  const otherId = await seedAgent('ZzOtherUserSecret', undefined, { userId: USER2 })
  let thrown = null
  try {
    await runAgentChat({ userId: USER, agentIds: [aId, otherId], task: 'Agree the refund window.' })
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, 'the chat must throw for another user\'s agent')
  assert.strictEqual(thrown.message, 'Agent not found')
  assert.ok(!thrown.message.includes('ZzOtherUserSecret'), 'the error must not leak the other agent\'s name')
  const rows = await dbFake.__db.collection('workflow_runs').find({}).toArray()
  assert.strictEqual(rows.length, 0)
})

test('chat: a chat with itself is refused', async () => {
  const aId = await seedAgent('Lead Agent')
  await assert.rejects(
    runAgentChat({ userId: USER, agentIds: [aId, aId], task: 'Agree the refund window.' }),
    /exactly two different agents/,
  )
})

// ── Quota safety (C7) ────────────────────────────────────────────────

test('chat: a provider 429 mid-chat retries at most twice, then stops honestly, transcript preserved', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  const { calls, runTurn } = scriptedTurns([
    { output: MESSAGE_TO_B('Billing Agent') },
    {
      ok: false,
      output: '',
      error: 'Quota exceeded.',
      failures: [{ provider: 'google', status: 429, message: 'Quota exceeded for the free tier.' }],
      trace: [],
    },
  ])
  const result = await runAgentChat(
    { userId: USER, agentIds: [aId, bId], task: 'Agree the refund window.' },
    { runTurn, persist: recordingPersist().persist },
  )
  assert.strictEqual(result.status, 'failed')
  assert.strictEqual(result.rateLimited, true)
  assert.ok((result.note || '').includes('rate limit'), `note: ${result.note}`)
  assert.ok((result.note || '').includes('429'), `note: ${result.note}`)
  assert.ok((result.failureDetail || '').includes('429'), `failureDetail: ${result.failureDetail}`)
  assert.strictEqual(result.transcript.length, 1, 'the good turn before the 429 must be preserved')
  assert.strictEqual(result.transcript[0].kind, 'message')
  // C7 (amended, A13): the failed turn retries at most twice with
  // backoff (1 first attempt + 2 retries = 4 runTurn calls), then the
  // chat still stops honestly with the rate-limit note — never an
  // unbounded retry loop.
  assert.strictEqual(calls.length, 4, 'the failed turn must retry at most twice, then stop')
  const row = await chatRow(result.runId)
  assert.strictEqual(row.status, 'failed')
  assert.strictEqual(row.steps.length, 1)
  assert.strictEqual(row.output.transcript.length, 1)
})

// ── Real whole-graph path (J1, no runTurn fake) ──────────────────────

test('chat: real path — light graphs, fake LLM/DB, transcript on the bus, child rows link back', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  // One canned text serves both speakers: the lead messages B without
  // requiring a reply, so B's identical turn is a message to itself —
  // which the loop treats as its final answer and completes the chat.
  llmFake.__setText(JSON.stringify({
    kind: 'message', to: 'Billing Agent', text: 'What is the refund window?', requiresResponse: false,
  }))
  const result = await runAgentChat({ userId: USER, agentIds: [aId, bId], task: 'Agree the refund window.' })
  assert.strictEqual(result.status, 'completed', `status=${result.status} note=${result.note || ''}`)
  assert.strictEqual(result.finalText, 'What is the refund window?')
  assert.strictEqual(result.exchanges, 2)
  assert.strictEqual(result.transcript.length, 2)
  assert.strictEqual(result.transcript[0].kind, 'message')
  assert.strictEqual(result.transcript[1].kind, 'final')
  // The transcript persisted on the real bus, threaded: B's final
  // answers the lead's message, so its parent is the lead's message.
  const bus = await dbFake.__db.collection('agent_messages')
    .find({ userId: USER, workflowRunId: result.runId }).sort({ createdAt: 1 }).toArray()
  assert.strictEqual(bus.length, 2, `bus messages: ${bus.length}`)
  assert.strictEqual(String(bus[1].parentMessageId), String(bus[0]._id))
  assert.strictEqual(bus[0].fromAgentId, aId)
  assert.strictEqual(bus[1].fromAgentId, bId)
  // Each turn ran the speaker's whole graph: the child rows exist and
  // link back to the chat run.
  assert.strictEqual(result.turnCalls.length, 2)
  for (const call of result.turnCalls) {
    assert.ok(call.runId, 'each turn must carry its runWorkflow row id')
    const child = await dbFake.__db.collection('workflow_runs').findOne({ _id: new ObjectId(call.runId) })
    assert.ok(child, `child row ${call.runId} must exist`)
    assert.strictEqual(String(child.parentRunId), result.runId)
  }
  const children = await dbFake.__db.collection('workflow_runs')
    .find({ userId: USER, parentRunId: result.runId }).toArray()
  assert.strictEqual(children.length, 2, `expected 2 child rows, got ${children.length}`)
  // The run row: completed, one type-'team' step per turn.
  const row = await chatRow(result.runId)
  assert.strictEqual(row.status, 'completed')
  assert.strictEqual(row.mode, 'chat')
  assert.strictEqual(row.steps.length, 2)
  assert.ok(row.steps.every((s) => s.type === 'team'))
  assert.strictEqual(row.output.text, 'What is the refund window?')
  assert.strictEqual(row.output.transcript.length, 2)
  // Two real LLM calls (one per light graph), counted from the traces —
  // plus one critic evaluation per generated turn (R1): the executor
  // critic on each speaker's graph, and one more teamLoop critic on
  // the final turn (A10) — the same final text judged twice, accepted
  // as a known inefficiency, not deduplicated.
  assert.strictEqual(result.llmCalls, 2, `llmCalls=${result.llmCalls}`)
  assert.strictEqual(llmFake.__calls().filter((c) => !llmFake.isCriticCall(c)).length, 2)
  assert.strictEqual(llmFake.__calls().length, 5)
})

test('chat: real path — a nested ask inside a speaker runs at depth 2', async () => {
  const cId = await seedAgent('Refund Agent')
  const bId = await seedAgent('Billing Agent', askGraph(cId))
  const aId = await seedAgent('Lead Agent')
  llmFake.__setText(JSON.stringify({
    kind: 'message', to: 'Billing Agent', text: 'What is the refund window?', requiresResponse: false,
  }))
  const result = await runAgentChat({ userId: USER, agentIds: [aId, bId], task: 'Agree the refund window.' })
  assert.strictEqual(result.status, 'completed', `status=${result.status} note=${result.note || ''}`)
  assert.strictEqual(result.turnCalls.length, 2)
  const bTurn = result.turnCalls.find((c) => c.agentId === bId)
  assert.ok(bTurn && bTurn.runId, 'B\'s turn must carry its run id')
  // C ran as a nested call from B's graph (depth 2, still allowed):
  // C's row links to B's turn row, not to the chat row.
  const cRows = await dbFake.__db.collection('workflow_runs')
    .find({ userId: USER, agentId: cId }).toArray()
  assert.strictEqual(cRows.length, 1, `expected 1 C row, got ${cRows.length}`)
  assert.strictEqual(String(cRows[0].parentRunId), bTurn.runId)
  assert.strictEqual(cRows[0].status, 'success')
})

// ── Wiring: orchestrate mode 'chat' + schema ─────────────────────────

test('chat: orchestrate mode chat runs the chat and maps the result', async () => {
  const aId = await seedAgent('Lead Agent')
  const bId = await seedAgent('Billing Agent')
  llmFake.__setText(FINAL_14)
  const result = await orchestrate({
    agentId: aId,
    input: 'Agree the refund window.',
    userId: USER,
    mode: 'chat',
    secondAgentId: bId,
  })
  assert.strictEqual(result.status, 'completed', `status=${result.status}`)
  assert.ok(result.runId, 'the chat run id must be returned')
  assert.strictEqual(result.tasksCompleted, 1)
  assert.strictEqual(result.tasksFailed, 0)
  assert.strictEqual(result.output.text, 'The refund window is 14 days.')
  assert.strictEqual(result.output.transcript.length, 1)
  assert.strictEqual(result.output.transcript[0].kind, 'final')
  const row = await chatRow(result.runId)
  assert.strictEqual(row.status, 'completed')
  assert.strictEqual(row.mode, 'chat')
  const events = await dbFake.__db.collection('execution_events')
    .find({ workflowRunId: result.runId }).toArray()
  // R1: the chat final turn is critic-evaluated, so the run carries a
  // second event — the run.completed event plus the evaluation.created one.
  const runEvents = events.filter((e) => e.type === 'run.completed')
  assert.strictEqual(runEvents.length, 1)
  assert.strictEqual(runEvents[0].payload.mode, 'chat')
  assert.strictEqual(events.filter((e) => e.type === 'evaluation.created').length, 1, 'the chat final turn must be critic-evaluated once')
})

test('chat: orchestrate mode chat without a second agent throws plainly', async () => {
  const aId = await seedAgent('Lead Agent')
  await assert.rejects(
    orchestrate({ agentId: aId, input: 'Agree the refund window.', userId: USER, mode: 'chat' }),
    /exactly two different agents/,
  )
})

test('chat: schema accepts mode chat with its params, and still bounds them', () => {
  const ok = orchestrationRequestSchema.safeParse({
    agentId: 'agent-1', input: 'do the job', mode: 'chat',
    secondAgentId: 'agent-2', maxExchanges: 5, timeBudgetMs: 60000,
  })
  assert.strictEqual(ok.success, true, `issues: ${JSON.stringify(ok.success ? '' : ok.error.issues)}`)
  assert.strictEqual(ok.data.mode, 'chat')
  assert.strictEqual(ok.data.secondAgentId, 'agent-2')
  assert.strictEqual(ok.data.maxExchanges, 5)
  const badCap = orchestrationRequestSchema.safeParse({
    agentId: 'agent-1', input: 'do the job', mode: 'chat', secondAgentId: 'agent-2', maxExchanges: 11,
  })
  assert.strictEqual(badCap.success, false, 'maxExchanges above 10 must be rejected')
  const badBudget = orchestrationRequestSchema.safeParse({
    agentId: 'agent-1', input: 'do the job', mode: 'chat', secondAgentId: 'agent-2', timeBudgetMs: 999,
  })
  assert.strictEqual(badBudget.success, false, 'timeBudgetMs below 1000 must be rejected')
  const old = orchestrationRequestSchema.safeParse({
    agentId: 'agent-1', input: 'do the job', mode: 'team',
  })
  assert.strictEqual(old.success, true, 'the existing modes must keep parsing')
})
