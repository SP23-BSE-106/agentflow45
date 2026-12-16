/**
 * Agent-to-agent chat UI tests (Job 3, Phase 2 — Lane F: C4/C7/D7).
 *
 * Pure-helper tests for the chat rules in
 * src/components/runs/TeamConversation.tsx — the module the dashboard
 * entry (src/app/dashboard/orchestrate/page.tsx) and the testing
 * sandbox (src/app/testing-sandbox/page.tsx) both already import, so
 * the pick guard, the quota warning, the chat-start shape and the
 * end-state words are proven once and enforced the same in both
 * places. No DB, no provider, no browser.
 *
 * What is covered:
 * - Quota rule (C7): the minimum estimate is turns + 3 setup calls
 *   (contract §6); the warning fires at the planned whole-graph figure
 *   (2 calls/turn → 10 turns is 23 calls vs 15 free/min) and stays
 *   silent when the plan fits in one window; the warning names the
 *   numbers it used.
 * - Pick guard (C4/D7): fewer than two agents, an unpicked agent, and
 *   the same agent twice all fail in plain words; two different agents
 *   pass.
 * - Chat-start shape (J3, as landed by Lane E, reconciled at merge
 *   R5): the request is exactly
 *   {agentId, input, mode: 'chat', secondAgentId} with the task
 *   trimmed into `input`, posted to /api/orchestrate; the response
 *   parser takes the run id, the precise status from `output.status`
 *   (cap-exceeded / budget-exceeded ride there), the final text from
 *   `output.text`, the transcript from `output.transcript`, the
 *   failure reason from `output.error`, and the measured LLM-call
 *   count from top-level `llmCalls` (null when unreported); it keeps
 *   reading the older string-output / finalText / messages shapes,
 *   defaults a missing status to running, and refuses a reply with
 *   no run id instead of inventing one.
 * - Turn counting (C7): agent messages count as turns, system messages
 *   (status notes, approval notes, no sender) do not.
 * - End-state text (C4/C7): completed, turn cap, time budget, provider
 *   failure (reason named, long reasons clipped), cancellation and an
 *   unknown status all read in plain words, and a stopped-early chat is
 *   never presented as finished.
 *
 * What is NOT covered here, honestly: clicking Start in a browser, the
 * live transcript polling, and the server side of the chat-start call
 * (Lane E owns the API; the live proof P5/P6 in Lane G runs it with
 * real agents). What this file does prove is the exact words and
 * numbers the pages render — the helpers are the pages' only source
 * for them.
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/agent-to-agent-chat-ui.cjs')
 * tsconfig.json change the coordinator makes at merge (do NOT edit it
 * in this lane): add the component module to the include list, so the
 * phase-3 tsc compiles it into out/ for the require hook:
 *   ../../src/components/runs/**\/*
 * (Its transitive imports — ui/Card, ui/Button, lib/utils,
 * lib/teamConversation — compile in as dependencies, as they do for
 * every other included module.)
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const {
  AGENT_CHAT_ENDPOINT,
  AGENT_CHAT_PLANNED_CALLS_PER_TURN,
  AGENT_CHAT_SETUP_LLM_CALLS,
  AGENT_CHAT_TIME_BUDGET_MINUTES,
  AGENT_CHAT_TURN_CAP,
  FREE_TIER_REQUESTS_PER_MINUTE,
  buildAgentChatRequest,
  chatEndStateText,
  countChatTurns,
  estimateChatLlmCalls,
  estimateMinChatLlmCalls,
  freeTierQuotaWarning,
  parseAgentChatResponse,
  validateAgentChatPick,
} = require('@/components/runs/TeamConversation')

// ── Caps and rates (frozen numbers) ────────────────────────────────────

test('caps: 10 turns, 5 minutes, 15 free calls/min, 3 setup calls', () => {
  assert.strictEqual(AGENT_CHAT_TURN_CAP, 10)
  assert.strictEqual(AGENT_CHAT_TIME_BUDGET_MINUTES, 5)
  assert.strictEqual(FREE_TIER_REQUESTS_PER_MINUTE, 15)
  assert.strictEqual(AGENT_CHAT_SETUP_LLM_CALLS, 3)
  assert.strictEqual(AGENT_CHAT_PLANNED_CALLS_PER_TURN, 2)
})

// ── Quota rule (C7) ────────────────────────────────────────────────────

test('quota: minimum estimate is turns + 3 setup calls', () => {
  assert.strictEqual(estimateMinChatLlmCalls(10), 13)
  assert.strictEqual(estimateMinChatLlmCalls(0), 3)
  assert.strictEqual(estimateMinChatLlmCalls(12), 15)
  assert.strictEqual(estimateChatLlmCalls(10, 2), 23)
  assert.strictEqual(estimateChatLlmCalls(5, 2), 13)
})

test('quota: no warning when the minimum fits in one window', () => {
  assert.strictEqual(freeTierQuotaWarning(10, 1), null)
  assert.strictEqual(freeTierQuotaWarning(5, 2), null)
  assert.strictEqual(freeTierQuotaWarning(12, 1), null)
})

test('quota: warning at the default cap under the whole-graph plan', () => {
  // Default figure (2 calls/turn): 10 turns is 23 calls vs 15 free/min.
  const warning = freeTierQuotaWarning(AGENT_CHAT_TURN_CAP)
  assert.ok(typeof warning === 'string' && warning.length > 0, 'a warning must be returned')
  assert.ok(warning.includes('23'), `warning must name the planned calls: ${warning}`)
  assert.ok(warning.includes('15'), `warning must name the free-tier rate: ${warning}`)
  assert.ok(warning.includes('10'), `warning must name the turn cap: ${warning}`)
  assert.ok(
    warning.includes('stays on screen') || warning.includes('said so far'),
    `warning must say the transcript is kept: ${warning}`,
  )
})

test('quota: warning fires when the minimum itself exceeds the window', () => {
  const warning = freeTierQuotaWarning(13, 1)
  assert.ok(typeof warning === 'string', '13 turns at 1 call each is 16 calls — over 15')
  assert.ok(warning.includes('16'), `warning must name the planned calls: ${warning}`)
})

// ── Pick guard (C4/D7) ─────────────────────────────────────────────────

test('pick: fewer than two agents fails in plain words', () => {
  const one = validateAgentChatPick('a', 'b', 1)
  assert.strictEqual(one.ok, false)
  assert.ok(one.error.includes('at least two agents'), `error: ${one.error}`)
  assert.strictEqual(validateAgentChatPick('a', 'b', 0).ok, false)
})

test('pick: the same agent twice is refused', () => {
  const same = validateAgentChatPick('agent-a', 'agent-a', 3)
  assert.strictEqual(same.ok, false)
  assert.ok(same.error.includes('different'), `error: ${same.error}`)
  assert.ok(same.error.includes('itself'), `error: ${same.error}`)
})

test('pick: an unpicked agent fails, two different agents pass', () => {
  assert.strictEqual(validateAgentChatPick('', 'agent-b', 3).ok, false)
  assert.strictEqual(validateAgentChatPick('agent-a', '', 3).ok, false)
  assert.deepStrictEqual(validateAgentChatPick('agent-a', 'agent-b', 2), { ok: true })
})

// ── Chat-start shape (J3, frozen) ──────────────────────────────────────

test('start: request is exactly {agentId, input, mode: chat, secondAgentId}, task trimmed', () => {
  assert.strictEqual(AGENT_CHAT_ENDPOINT, '/api/orchestrate')
  assert.deepStrictEqual(
    buildAgentChatRequest({ agentAId: 'agent-a', agentBId: 'agent-b' }, '  Settle the refund question.  '),
    { agentId: 'agent-a', input: 'Settle the refund question.', mode: 'chat', secondAgentId: 'agent-b' },
  )
})

test('start: landed chat reply parses — precise status, text, transcript, error, llmCalls', () => {
  const messages = [
    { _id: 'm1', fromAgentId: 'agent-a', toAgentId: 'agent-b', type: 'message', text: 'What is the refund policy?' },
    { _id: 'm2', fromAgentId: 'agent-b', toAgentId: 'agent-a', type: 'message', text: 'Refunds within 7 days.' },
  ]
  const parsed = parseAgentChatResponse({
    runId: 'run-1',
    status: 'failed',
    output: { text: '', transcript: messages, error: 'The chat stopped at the 10-turn limit.', status: 'cap-exceeded' },
    llmCalls: 21,
  })
  assert.strictEqual(parsed.ok, true)
  assert.strictEqual(parsed.chat.runId, 'run-1')
  // The precise status rides in output.status, not the collapsed top-level 'failed'.
  assert.strictEqual(parsed.chat.status, 'cap-exceeded')
  assert.strictEqual(parsed.chat.finalText, '')
  assert.strictEqual(parsed.chat.messages.length, 2)
  assert.strictEqual(parsed.chat.error, 'The chat stopped at the 10-turn limit.')
  assert.strictEqual(parsed.chat.llmCalls, 21)
})

test('start: orchestrate-shaped reply parses — run id, status, output, transcript', () => {
  const messages = [
    { _id: 'm1', fromAgentId: 'agent-a', toAgentId: 'agent-b', type: 'message', text: 'What is the refund policy?' },
    { _id: 'm2', fromAgentId: 'agent-b', toAgentId: 'agent-a', type: 'message', text: 'Refunds within 7 days.' },
  ]
  const parsed = parseAgentChatResponse({
    runId: 'run-1',
    status: 'running',
    output: '',
    messages,
  })
  assert.strictEqual(parsed.ok, true)
  assert.strictEqual(parsed.chat.runId, 'run-1')
  assert.strictEqual(parsed.chat.status, 'running')
  assert.strictEqual(parsed.chat.finalText, '')
  assert.strictEqual(parsed.chat.messages.length, 2)
  assert.strictEqual(parsed.chat.error, '')
  assert.strictEqual(parsed.chat.llmCalls, null)
})

test('start: llmCalls must be a real non-negative number, else null', () => {
  const missing = parseAgentChatResponse({ runId: 'r', status: 'completed', output: { text: 'done' } })
  assert.strictEqual(missing.chat.llmCalls, null)
  const negative = parseAgentChatResponse({ runId: 'r', status: 'completed', output: { text: 'done' }, llmCalls: -1 })
  assert.strictEqual(negative.chat.llmCalls, null)
  const fractional = parseAgentChatResponse({ runId: 'r', status: 'completed', output: { text: 'done' }, llmCalls: 7.8 })
  assert.strictEqual(fractional.chat.llmCalls, 7)
})

test('start: final text comes from output, or from finalText', () => {
  const fromOutput = parseAgentChatResponse({ runId: 'r', status: 'completed', output: 'Agreed: 7 days.' })
  assert.strictEqual(fromOutput.ok, true)
  assert.strictEqual(fromOutput.chat.finalText, 'Agreed: 7 days.')
  const fromFinal = parseAgentChatResponse({ runId: 'r', status: 'completed', finalText: 'Agreed: 7 days.' })
  assert.strictEqual(fromFinal.ok, true)
  assert.strictEqual(fromFinal.chat.finalText, 'Agreed: 7 days.')
})

test('start: missing status means still running; missing messages means none yet', () => {
  const parsed = parseAgentChatResponse({ runId: 'r' })
  assert.strictEqual(parsed.ok, true)
  assert.strictEqual(parsed.chat.status, 'running')
  assert.deepStrictEqual(parsed.chat.messages, [])
  assert.strictEqual(parsed.chat.finalText, '')
})

test('start: a reply with no run id is refused, never invented', () => {
  const noId = parseAgentChatResponse({ status: 'running', output: 'hello' })
  assert.strictEqual(noId.ok, false)
  assert.ok(noId.error.includes('run id'), `error: ${noId.error}`)
  assert.strictEqual(parseAgentChatResponse(null).ok, false)
  assert.strictEqual(parseAgentChatResponse('ok').ok, false)
  assert.strictEqual(parseAgentChatResponse({ runId: '   ' }).ok, false)
})

// ── Turn counting (C7) ─────────────────────────────────────────────────

function agentMsg(id, from) {
  return { _id: id, fromAgentId: from, toAgentId: 'agent-b', type: 'message', text: 'hello' }
}

test('turns: agent messages count, system messages do not', () => {
  assert.strictEqual(countChatTurns([]), 0)
  assert.strictEqual(countChatTurns([agentMsg('m1', 'agent-a'), agentMsg('m2', 'agent-b')]), 2)
  // A status note and an approval note are not turns.
  assert.strictEqual(
    countChatTurns([
      agentMsg('m1', 'agent-a'),
      { _id: 's1', type: 'status', text: 'Run started' },
      { _id: 's2', type: 'approval_request', text: 'Waiting for approval' },
      agentMsg('m2', 'agent-b'),
    ]),
    2,
  )
  // A message with no sender is a system message, not a turn.
  assert.strictEqual(countChatTurns([{ _id: 's3', type: 'message', text: 'System note' }]), 0)
})

// ── End-state text (C4/C7) ─────────────────────────────────────────────

test('end: finished chat says so and points at the final answer', () => {
  const text = chatEndStateText('completed', { finalText: 'Agreed: 7 days.' })
  assert.ok(text.includes('finished'), `text: ${text}`)
  assert.ok(text.includes('final answer'), `text: ${text}`)
  assert.ok(!text.includes('stopped'), `a finished chat must not read as stopped: ${text}`)
})

test('end: turn cap names the 10-turn limit and keeps the transcript', () => {
  const text = chatEndStateText('cap-exceeded')
  assert.ok(text.includes('10-turn limit'), `text: ${text}`)
  assert.ok(text.includes('without a final answer'), `text: ${text}`)
  assert.ok(text.includes('Everything said so far is above'), `text: ${text}`)
})

test('end: time budget names the 5-minute limit', () => {
  const text = chatEndStateText('budget-exceeded')
  assert.ok(text.includes('5-minute limit'), `text: ${text}`)
  assert.ok(text.includes('without a final answer'), `text: ${text}`)
})

test('end: provider failure names the failure, never a fake completion', () => {
  const named = chatEndStateText('failed', { error: 'Gemini is unavailable right now (429).' })
  assert.ok(named.includes('Gemini is unavailable right now (429)'), `text: ${named}`)
  assert.ok(!named.includes('finished'), `a failed chat must not read as finished: ${named}`)
  const unnamed = chatEndStateText('failed')
  assert.ok(unnamed.includes('could not answer'), `text: ${unnamed}`)
  // A long provider dump is clipped, not pasted whole.
  const long = chatEndStateText('failed', { error: 'x'.repeat(500) })
  assert.ok(long.length < 300, `long reasons must be clipped: ${long.length} chars`)
  assert.ok(long.includes('…'), `clipped reason must show it was cut: ${long}`)
})

test('end: cancellation and unknown statuses end honestly', () => {
  assert.ok(chatEndStateText('cancelled').includes('stopped'), 'cancelled must read as stopped')
  const unknown = chatEndStateText('weird-status')
  assert.ok(unknown.includes('ended'), `text: ${unknown}`)
  assert.ok(!unknown.includes('finished'), `an unknown end must not read as finished: ${unknown}`)
})
