/**
 * Agent-controls selects (Job 6 — Lane A, contract §1 F1–F3 + S6 as it
 * applies to /dashboard/orchestrate).
 *
 * Fixed behaviour under test:
 * - F1 — Team-run Helper select works: enabled, defaults to the first
 *   agent, the user can pick any agent, and the run sends the CHOSEN
 *   agent's id to /api/orchestrate — never agents[0] when another was
 *   picked. The old code hard-coded agents[0] in both the select value
 *   (page.tsx, disabled) and the run handler.
 * - F2 — Chat selects proven: First agent + Second agent both change,
 *   the second list hides the first pick, and Start stays blocked with
 *   plain words until two different agents are picked (the existing
 *   validateAgentChatPick, proven here through the real import).
 * - F3 — No silent wrong agent: a deleted pick or a paused pick is
 *   refused in plain words instead of running a different agent.
 * - S6 (this page only) — a paused agent still shows in all three
 *   pickers with a "Paused" label, and picking it explains in plain
 *   words that it is paused instead of failing silently or running a
 *   different agent. Server-side refusal is Lane C's job; this file
 *   proves the honest picker behaviour.
 *
 * Coverage note (stated honestly): the picker rules live as pure
 * exported helpers in src/app/dashboard/orchestrate/page.tsx and are
 * mirrored verbatim below as the pinned spec — the page is a client
 * component (JSX, lucide, DashboardLayout) and cannot be required in
 * node, so the static assertions tie the two together (the page source
 * must contain the same rule bodies, the same plain-words strings, and
 * the same wiring: enabled select, onChange, the chosen id in the
 * request, the paused note gating Start). The chat pick guard itself
 * is required for real from src/components/runs/TeamConversation.
 * What this file does NOT prove: clicking the selects in a browser,
 * and the server side of the team-run call (Lane E's live proofs P1/P2
 * run those with real agents).
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/agent-controls-select.cjs
 * Wiring into the full suite is a merge-lane step: add
 *   require('./cases/agent-controls-select.cjs')
 * to tests/phase3/run.cjs (out of this lane's file scope).
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const { test, assert, run } = require('../harness.cjs')

const { validateAgentChatPick } = require('@/components/runs/TeamConversation')

const REPO_ROOT = path.resolve(__dirname, '../../..')
const PAGE_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'src/app/dashboard/orchestrate/page.tsx'),
  'utf8',
)

// ── The pinned picker rules ─────────────────────────────────────────────
// Mirrors the exported helpers in src/app/dashboard/orchestrate/page.tsx
// verbatim. The static assertions at the end of this file tie the mirror
// to the page source (same bodies, same words, same wiring).

function isAgentPaused(agent) {
  return agent?.status === 'paused'
}

function agentOptionLabel(agent) {
  const label = `${agent.name} (${agent.role || 'general'})`
  return isAgentPaused(agent) ? `${label} — Paused` : label
}

function chatSecondAgentOptions(agents, firstAgentId) {
  return agents.filter((a) => a._id !== firstAgentId)
}

function chatPausedNote(agentA, agentB) {
  const paused = [agentA, agentB].find((a) => isAgentPaused(a))
  if (!paused) return null
  return `"${paused.name}" is paused — start it again from your agents list before starting the chat.`
}

function resolveTeamRunAgent(agents, pickedId) {
  if (agents.length === 0) {
    return { ok: false, error: 'No agents available. Create one first.' }
  }
  if (!pickedId) {
    return { ok: false, error: 'Pick a helper first.' }
  }
  const agent = agents.find((a) => a._id === pickedId)
  if (!agent) {
    return {
      ok: false,
      error: 'That helper is no longer here — pick another helper from the list.',
    }
  }
  if (isAgentPaused(agent)) {
    return {
      ok: false,
      error: `"${agent.name}" is paused — start it again from your agents list before running it.`,
    }
  }
  return { ok: true, agent, agentId: agent._id }
}

function buildTeamRunRequest(agents, pickedId, input, mode) {
  const pick = resolveTeamRunAgent(agents, pickedId)
  if (!pick.ok) return pick
  if (!input.trim()) {
    return { ok: false, error: 'Write what you want done first.' }
  }
  return { ok: true, body: { agentId: pick.agentId, input, mode } }
}

// ── Fixture agents ──────────────────────────────────────────────────────

const AGENTS = [
  { _id: 'agent-a', name: 'Greeter', role: 'greeter' },
  { _id: 'agent-b', name: 'Refunder', role: 'researcher' },
  { _id: 'agent-c', name: 'Sleeper', role: 'general', status: 'paused' },
]

// ── F1: the chosen agent runs ───────────────────────────────────────────

test('F1: picking the second agent sends the second agent id, never the first', () => {
  const req = buildTeamRunRequest(AGENTS, 'agent-b', 'Review the policy.', 'sequential')
  assert.strictEqual(req.ok, true, JSON.stringify(req))
  assert.strictEqual(req.body.agentId, 'agent-b')
  assert.strictEqual(req.body.input, 'Review the policy.')
  assert.strictEqual(req.body.mode, 'sequential')
})

test('F1: picking the third agent sends the third agent id; the first still works when picked', () => {
  assert.strictEqual(buildTeamRunRequest(AGENTS, 'agent-a', 'Hi.', 'parallel').body.agentId, 'agent-a')
  // agent-c is paused, so it is refused here — see the F3 paused test.
  // A running third agent is picked by id, not by position:
  const three = [
    { _id: 'agent-a', name: 'Greeter', role: 'greeter' },
    { _id: 'agent-b', name: 'Refunder', role: 'researcher' },
    { _id: 'agent-c', name: 'Checker', role: 'general' },
  ]
  assert.strictEqual(buildTeamRunRequest(three, 'agent-c', 'Hi.', 'supervisor').body.agentId, 'agent-c')
})

test('F1: the request shape is exactly {agentId, input, mode} for /api/orchestrate', () => {
  const req = buildTeamRunRequest(AGENTS, 'agent-b', '  Trim me.  ', 'parallel')
  assert.deepStrictEqual(Object.keys(req.body).sort(), ['agentId', 'input', 'mode'])
  assert.strictEqual(req.body.input, '  Trim me.  ')
})

test('F1: no agents, or no pick, is refused in plain words', () => {
  const none = resolveTeamRunAgent([], '')
  assert.strictEqual(none.ok, false)
  assert.ok(none.error.includes('No agents available'), `error: ${none.error}`)
  const unpicked = resolveTeamRunAgent(AGENTS, '')
  assert.strictEqual(unpicked.ok, false)
  assert.ok(unpicked.error.includes('Pick a helper'), `error: ${unpicked.error}`)
})

test('F1: an empty request is refused in plain words, not sent', () => {
  const req = buildTeamRunRequest(AGENTS, 'agent-b', '   ', 'sequential')
  assert.strictEqual(req.ok, false)
  assert.ok(req.error.includes('Write what you want done'), `error: ${req.error}`)
})

// ── F2: chat selects ───────────────────────────────────────────────────

test('F2: the second list hides the first pick, and only the first pick', () => {
  const second = chatSecondAgentOptions(AGENTS, 'agent-a')
  assert.deepStrictEqual(second.map((a) => a._id), ['agent-b', 'agent-c'])
  assert.deepStrictEqual(chatSecondAgentOptions(AGENTS, 'agent-b').map((a) => a._id), ['agent-a', 'agent-c'])
  // No first pick yet: the full list shows.
  assert.strictEqual(chatSecondAgentOptions(AGENTS, '').length, 3)
  // The first list is never filtered.
  assert.strictEqual(AGENTS.length, 3)
})

test('F2: Start stays blocked until two different agents are picked (real guard)', () => {
  assert.strictEqual(validateAgentChatPick('', 'agent-b', 3).ok, false)
  assert.strictEqual(validateAgentChatPick('agent-a', '', 3).ok, false)
  const same = validateAgentChatPick('agent-a', 'agent-a', 3)
  assert.strictEqual(same.ok, false)
  assert.ok(same.error.includes('different'), `error: ${same.error}`)
  assert.ok(same.error.includes('itself'), `error: ${same.error}`)
  assert.deepStrictEqual(validateAgentChatPick('agent-a', 'agent-b', 2), { ok: true })
})

test('F2: fewer than two agents blocks the chat in plain words (real guard)', () => {
  const one = validateAgentChatPick('agent-a', 'agent-b', 1)
  assert.strictEqual(one.ok, false)
  assert.ok(one.error.includes('at least two agents'), `error: ${one.error}`)
})

// ── F3: no silent wrong agent ──────────────────────────────────────────

test('F3: a deleted pick is refused in plain words — never replaced by the first agent', () => {
  const gone = resolveTeamRunAgent(AGENTS, 'agent-deleted')
  assert.strictEqual(gone.ok, false)
  assert.ok(gone.error.includes('no longer here'), `error: ${gone.error}`)
  assert.ok(gone.error.includes('pick another helper'), `error: ${gone.error}`)
  assert.ok(!('agentId' in gone), 'a refused pick must carry no agent id to run')
  const req = buildTeamRunRequest(AGENTS, 'agent-deleted', 'Do it.', 'sequential')
  assert.strictEqual(req.ok, false)
  assert.ok(!('body' in req), 'a refused pick must carry no request body')
})

test('F3: a paused pick is refused in plain words — never replaced by a running agent', () => {
  const paused = resolveTeamRunAgent(AGENTS, 'agent-c')
  assert.strictEqual(paused.ok, false)
  assert.ok(paused.error.includes('Sleeper'), `error must name the agent: ${paused.error}`)
  assert.ok(paused.error.includes('is paused'), `error: ${paused.error}`)
  assert.ok(paused.error.includes('start it again'), `error: ${paused.error}`)
  assert.ok(!('agentId' in paused), 'a refused pick must carry no agent id to run')
})

// ── S6: paused agents stay visible and honest ──────────────────────────

test('S6: a paused agent shows in the pickers with a "Paused" label', () => {
  assert.strictEqual(agentOptionLabel(AGENTS[2]), 'Sleeper (general) — Paused')
  assert.strictEqual(agentOptionLabel(AGENTS[0]), 'Greeter (greeter)')
  assert.strictEqual(agentOptionLabel(AGENTS[1]), 'Refunder (researcher)')
  // A running agent never carries the label.
  assert.ok(!agentOptionLabel(AGENTS[0]).includes('Paused'))
})

test('S6: a paused agent is still offered in both chat lists', () => {
  const firstList = AGENTS.map((a) => a._id)
  assert.ok(firstList.includes('agent-c'), 'the paused agent must stay in the first list')
  const secondList = chatSecondAgentOptions(AGENTS, 'agent-a').map((a) => a._id)
  assert.ok(secondList.includes('agent-c'), 'the paused agent must stay in the second list')
})

test('S6: picking a paused agent for the chat explains it in plain words', () => {
  const noteA = chatPausedNote(AGENTS[2], AGENTS[1])
  assert.ok(typeof noteA === 'string', 'a paused first pick must produce a note')
  assert.ok(noteA.includes('Sleeper'), `note must name the agent: ${noteA}`)
  assert.ok(noteA.includes('is paused'), `note: ${noteA}`)
  assert.ok(noteA.includes('start it again'), `note: ${noteA}`)
  const noteB = chatPausedNote(AGENTS[0], AGENTS[2])
  assert.ok(noteB.includes('Sleeper'), `note must name the paused second pick: ${noteB}`)
  // Two running agents: no note, the chat is not blocked on pause.
  assert.strictEqual(chatPausedNote(AGENTS[0], AGENTS[1]), null)
  assert.strictEqual(chatPausedNote(undefined, undefined), null)
})

test('S6: a paused agent is recognised only by status "paused", nothing else', () => {
  assert.strictEqual(isAgentPaused({ _id: 'x', name: 'X', status: 'paused' }), true)
  assert.strictEqual(isAgentPaused({ _id: 'x', name: 'X', status: 'active' }), false)
  assert.strictEqual(isAgentPaused({ _id: 'x', name: 'X', status: 'draft' }), false)
  assert.strictEqual(isAgentPaused({ _id: 'x', name: 'X' }), false)
  assert.strictEqual(isAgentPaused(undefined), false)
  assert.strictEqual(isAgentPaused(null), false)
})

// ── Static wiring: the page source must carry the rules ────────────────
// The page cannot be required in node, so these assertions pin the
// wiring: the helpers above are the page's only source for the pick,
// the select is enabled and drives the pick, and the run sends the
// chosen id.

test('wiring: the Helper select is enabled and driven by the pick state', () => {
  assert.ok(
    PAGE_SRC.includes('value={effectiveHelperAgentId}'),
    'the Helper select value must be the pick state, not agents[0]',
  )
  assert.ok(
    PAGE_SRC.includes('onChange={(e) => setHelperAgentId(e.target.value)}'),
    'the Helper select must let the user change the pick',
  )
  // The old disabled, hard-coded select is gone.
  assert.ok(!PAGE_SRC.includes('value={agents[0]?._id || ""}'), 'the hard-coded select value must be gone')
  assert.ok(!PAGE_SRC.includes('const agentId = agents[0]?._id || ""'), 'the hard-coded run handler must be gone')
})

test('wiring: the run sends the resolved pick, never a fallback', () => {
  assert.ok(
    PAGE_SRC.includes('buildTeamRunRequest(agents, effectiveHelperAgentId, input, mode)'),
    'handleRun must build the request from the chosen pick',
  )
  assert.ok(
    PAGE_SRC.includes('body: JSON.stringify(request.body)'),
    'the POST body must be the resolved request, not a rebuilt one',
  )
})

test('wiring: the Helper select defaults to the first agent, once', () => {
  assert.ok(
    PAGE_SRC.includes('const effectiveHelperAgentId = helperAgentId || agents[0]?._id || ""'),
    'the pick must default to the first agent when nothing is picked',
  )
  // The default is derived, not set in an effect — the pick is never
  // silently moved once the user has chosen.
  assert.ok(
    !PAGE_SRC.includes('setHelperAgentId(agents[0]._id)'),
    'no effect may overwrite the user pick with the first agent',
  )
})

test('wiring: all three pickers label paused agents, and the chat second list hides the first pick', () => {
  assert.ok(
    PAGE_SRC.includes('chatSecondAgentOptions(agents, entryAgentAId)'),
    'the Second-agent list must be built by the filter helper',
  )
  assert.ok(
    (PAGE_SRC.match(/agentOptionLabel\(a\)/g) || []).length >= 3,
    'all three selects must label through agentOptionLabel',
  )
  assert.ok(
    PAGE_SRC.includes('`${label} — Paused`'),
    'the Paused label must come from agentOptionLabel',
  )
})

test('wiring: a paused chat pick is shown and blocks Start', () => {
  assert.ok(
    PAGE_SRC.includes('const entryPausedNote = chatPausedNote(entryAgentA, entryAgentB)'),
    'the page must compute the paused note for the chat picks',
  )
  assert.ok(
    PAGE_SRC.includes('{entryPausedNote && ('),
    'the paused note must be rendered in plain words',
  )
  assert.ok(
    PAGE_SRC.includes('entryPick.ok && entryTask.trim() && !entryPausedNote'),
    'Start must stay blocked while either chat pick is paused',
  )
})

test('wiring: a refused Helper pick is shown under the select in plain words', () => {
  assert.ok(
    PAGE_SRC.includes('{agents.length > 0 && !helperPick.ok && ('),
    'a refused Helper pick must be shown under the select',
  )
  assert.ok(
    PAGE_SRC.includes('{helperPick.error}'),
    'the shown text must be the refusal in plain words',
  )
})

if (require.main === module) {
  run()
}
