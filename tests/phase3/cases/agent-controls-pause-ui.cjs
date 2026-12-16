/**
 * Agent Start/Pause UI tests (Job 6 — Lane B: S1, S2, S6 as it applies
 * to the list).
 *
 * What is covered:
 * - S1 — one clear state per agent, in plain words: Running (active) /
 *   Paused (paused) / Draft (draft or unknown). A paused agent NEVER
 *   shows as "Draft". The rule lives in ONE place now — the shared
 *   module src/lib/agents/status.ts (M-2 dedup; the agents list and
 *   the workflow builder used to carry byte-identical copies, and the
 *   builder's copy was deleted in M-3a) — so this file extracts the
 *   real shipped helpers from that module and runs them in plain node,
 *   then pins BOTH surfaces to it: the agents list and the builder
 *   must import the trio from "@/lib/agents/status" and render
 *   through it, so the two surfaces cannot disagree.
 * - S2 — the button word and the status it PATCHes to: Pause on a
 *   running agent (→ paused), Start on a paused agent (→ active),
 *   and NO button on a draft (a draft has never run). The PATCH
 *   itself lives in the shared `toggleAgentStatus` (same module);
 *   both pages wire their button to it and update the displayed
 *   state in place (no reload). The endpoint already accepts
 *   'paused' (handler validation), which this file pins so the buttons
 *   can never outrun the API.
 * - S6 (list) — a paused agent still appears in the list: the list
 *   renders every agent (no status filter feeds it) and the summary
 *   counts Paused separately instead of folding paused agents into
 *   "Draft".
 * - Builder durability — the builder's own saves must not silently
 *   un-pause an agent: both save bodies (auto-save PATCH and manual
 *   Save Draft PATCH) send "paused" while the agent is paused, and
 *   Deploy switches the strip back to active.
 * - Type — the Agent type carries 'paused' (src/lib/mongo/agent.ts).
 * - S6 (list) — a paused agent still appears in the list: the list
 *   renders every agent (no status filter feeds it) and the summary
 *   counts Paused separately instead of folding paused agents into
 *   "Draft".
 * - Builder durability — the builder's own saves must not silently
 *   un-pause an agent: both save bodies (auto-save PATCH and manual
 *   Save Draft PATCH) send "paused" while the agent is paused, and
 *   Deploy switches the strip back to active.
 * - Type — the Agent type carries 'paused' (src/lib/mongo/agent.ts).
 *
 * What is NOT covered here, honestly: clicking Pause/Start in a real
 * browser, and the live PATCH round-trip against a real /api/agents
 * (Lane E's live proofs P3/P4 run those). What this file proves is the
 * exact words, the exact next-states, and the exact wiring the pages
 * render — the shared module is the pages' only source for them.
 *
 * Registration (run.cjs — NOT edited by this lane; merge step adds it):
 *   require('./cases/agent-controls-pause-ui.cjs')
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const { test, assert } = require('../harness.cjs')

const REPO_ROOT = path.join(__dirname, '..', '..', '..')
const LIST_PATH = path.join(REPO_ROOT, 'src', 'app', 'dashboard', 'agents', 'page.tsx')
const BUILDER_PATH = path.join(REPO_ROOT, 'src', 'app', 'workflow-builder', 'page.tsx')
const STATUS_PATH = path.join(REPO_ROOT, 'src', 'lib', 'agents', 'status.ts')
const AGENT_TYPE_PATH = path.join(REPO_ROOT, 'src', 'lib', 'mongo', 'agent.ts')
const HANDLER_PATH = path.join(REPO_ROOT, 'src', 'app', 'api', 'agents', '[id]', 'handler.ts')
const ANALYTICS_PATH = path.join(REPO_ROOT, 'src', 'app', 'dashboard', 'analytics', 'page.tsx')

const listSrc = fs.readFileSync(LIST_PATH, 'utf8')
const builderSrc = fs.readFileSync(BUILDER_PATH, 'utf8')
const statusSrc = fs.readFileSync(STATUS_PATH, 'utf8')
const agentTypeSrc = fs.readFileSync(AGENT_TYPE_PATH, 'utf8')
const handlerSrc = fs.readFileSync(HANDLER_PATH, 'utf8')
const analyticsSrc = fs.readFileSync(ANALYTICS_PATH, 'utf8')

// ── Extract the shared module's pure helpers and run the real shipped code ──
// The helpers are plain function declarations with their closing brace at
// column 0, so the first "\n}\n" after the declaration is the end of the
// function. TypeScript strips the annotations; nothing else is needed —
// the helpers take only the status string. M-2/M-3a: the trio used to be
// defined in both pages; both copies are deleted and both pages import
// this one module, so the tables below run against the canonical module
// and the wiring tests pin that each page actually uses it.
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start !== -1, `helper ${name} not found in page`)
  const end = src.indexOf('\n}\n', start)
  assert.ok(end !== -1, `helper ${name} has no closing brace at column 0`)
  return src.slice(start, end + 3)
}

function loadHelpers(src, names) {
  const helperSrc = names.map((name) => extractFunction(src, name)).join('\n\n')
  const compiled = ts.transpileModule(
    `${helperSrc}\nmodule.exports = { ${names.join(', ')} };\n`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', compiled)(mod, mod.exports, require)
  return mod.exports
}

const canonical = loadHelpers(statusSrc, [
  'agentStatusLabel',
  'agentToggleLabel',
  'nextAgentStatus',
  'normalizeAgentStatus',
])
// The two surfaces share the one module, so there is no second copy to
// compare against: `list` and `builder` are the same canonical helpers,
// and the wiring tests below pin that each page imports and renders
// through them.
const list = canonical
const builder = canonical

// ── S1: one clear state per agent, in plain words ────────────────────────

test('S1: list labels are Running / Paused / Draft — paused is never Draft', () => {
  assert.strictEqual(list.agentStatusLabel('active'), 'Running')
  assert.strictEqual(list.agentStatusLabel('paused'), 'Paused')
  assert.strictEqual(list.agentStatusLabel('draft'), 'Draft')
  // No stored status (or an unknown one) is a draft: never deployed.
  assert.strictEqual(list.agentStatusLabel(undefined), 'Draft')
  assert.strictEqual(list.agentStatusLabel(null), 'Draft')
  assert.strictEqual(list.agentStatusLabel(''), 'Draft')
  assert.strictEqual(list.agentStatusLabel('archived'), 'Draft')
})

test('S1: the builder renders through the shared module, not its own copy', () => {
  assert.ok(
    builderSrc.includes('from "@/lib/agents/status"'),
    'builder must import the status helpers from the shared module',
  )
  assert.ok(
    builderSrc.includes('agentStatusLabel(agentStatus)'),
    'builder strip must render agentStatusLabel(agentStatus)',
  )
  assert.ok(
    !builderSrc.includes('function agentStatusLabel('),
    'the builder must no longer define its own agentStatusLabel',
  )
  assert.ok(
    !listSrc.includes('function agentStatusLabel('),
    'the list must no longer define its own agentStatusLabel',
  )
  assert.strictEqual(builder.agentStatusLabel('paused'), 'Paused')
})

test('S1: the list summary counts Paused separately, never folded into Draft', () => {
  assert.ok(
    listSrc.includes('agents.filter((a) => a.status === "paused").length} Paused'),
    'summary must count paused agents separately',
  )
  assert.ok(
    listSrc.includes('a.status !== "active" && a.status !== "paused"'),
    'the Draft count must exclude paused agents',
  )
})

test('S1: the list row shows the helper label, not an inline ternary', () => {
  assert.ok(
    listSrc.includes('{agentStatusLabel(agent.status)}'),
    'row must render agentStatusLabel(agent.status)',
  )
  assert.ok(
    !listSrc.includes('agent.status === "active" ? "Running" : "Draft"'),
    'the old mislabelling ternary (paused shown as Draft) must be gone',
  )
  assert.ok(listSrc.includes('"lamp-paused"'), 'a paused row must get the paused lamp')
})

test('S1: the Agent type carries paused', () => {
  assert.ok(
    agentTypeSrc.includes("status?: 'draft' | 'active' | 'paused'"),
    'Agent.status must include paused',
  )
})

// ── S2: Pause / Start buttons ────────────────────────────────────────────

test('S2: list toggle words and next states — Pause on running, Start on paused, none on draft', () => {
  assert.strictEqual(list.agentToggleLabel('active'), 'Pause')
  assert.strictEqual(list.nextAgentStatus('active'), 'paused')
  assert.strictEqual(list.agentToggleLabel('paused'), 'Start')
  assert.strictEqual(list.nextAgentStatus('paused'), 'active')
  assert.strictEqual(list.agentToggleLabel('draft'), null)
  assert.strictEqual(list.nextAgentStatus('draft'), null)
  assert.strictEqual(list.agentToggleLabel(undefined), null)
  assert.strictEqual(list.nextAgentStatus(undefined), null)
  assert.strictEqual(list.agentToggleLabel('archived'), null)
  assert.strictEqual(list.nextAgentStatus('archived'), null)
})

test('S2: the builder strip renders through the shared module, not its own copy', () => {
  assert.ok(
    builderSrc.includes('agentToggleLabel(agentStatus) && ('),
    'the strip button must render only when a toggle word exists (drafts get none)',
  )
  assert.ok(
    builderSrc.includes('from "@/lib/agents/status"'),
    'builder must import the toggle helpers from the shared module',
  )
  assert.ok(
    !builderSrc.includes('function agentToggleLabel('),
    'the builder must no longer define its own agentToggleLabel',
  )
  assert.ok(
    !builderSrc.includes('function nextAgentStatus('),
    'the builder must no longer define its own nextAgentStatus',
  )
  // The shared table itself is covered by the list test above; the
  // strip reads the same module, so it cannot disagree.
  assert.strictEqual(builder.agentToggleLabel('paused'), 'Start')
  assert.strictEqual(builder.nextAgentStatus('paused'), 'active')
})

test('S2: the list button calls the shared toggle and updates in place, no reload', () => {
  assert.ok(listSrc.includes('handleToggleStatus'), 'list must have a toggle handler')
  assert.ok(
    listSrc.includes('agentToggleLabel(agent.status) && ('),
    'the button must render only when a toggle word exists (drafts get none)',
  )
  assert.ok(
    listSrc.includes('toggleAgentStatus(agent._id, agent.status)'),
    'list toggle must call the shared toggleAgentStatus',
  )
  assert.ok(
    statusSrc.includes('body: JSON.stringify({ status: next })'),
    'the shared toggle must PATCH exactly { status: next }',
  )
  assert.ok(
    listSrc.includes('handleAgentUpdated({ ...agent, status: next })'),
    'toggle must update the displayed state in place from the new status',
  )
  assert.ok(!listSrc.includes('window.location.reload'), 'toggle must not reload the page')
})

test('S2: the builder strip calls the shared toggle and updates in place, no reload', () => {
  assert.ok(builderSrc.includes('handleToggleAgentStatus'), 'builder must have a toggle handler')
  assert.ok(
    builderSrc.includes('agentToggleLabel(agentStatus) && ('),
    'the strip button must render only when a toggle word exists (drafts get none)',
  )
  assert.ok(
    builderSrc.includes('toggleAgentStatus(agentId, agentStatus)'),
    'builder toggle must call the shared toggleAgentStatus',
  )
  assert.ok(
    statusSrc.includes('body: JSON.stringify({ status: next })'),
    'the shared toggle must PATCH exactly { status: next }',
  )
  assert.ok(
    builderSrc.includes('setAgentStatusBoth(result.status)'),
    'builder toggle must update the strip state in place from the new status',
  )
  assert.ok(
    builderSrc.includes('{agentId && agentStatus && ('),
    'the strip must render only once the GET has returned a state',
  )
  assert.ok(
    builderSrc.includes('setAgentStatusBoth(normalizeAgentStatus(agent?.status))'),
    'the strip state must come from the loaded agent record',
  )
})

test('S2: the PATCH endpoint the buttons call already accepts paused', () => {
  assert.ok(
    handlerSrc.includes("['draft', 'active', 'paused'].includes(body.status)"),
    'PATCH validation must accept paused',
  )
})

test('S2: the builder keeps a paused agent paused across its own saves', () => {
  // Both save bodies (auto-save PATCH and manual Save Draft PATCH) used
  // to send a hard-coded status "draft", which silently un-paused the
  // agent on the next save after pausing it in the builder.
  const occurrences = builderSrc.split(
    'agentStatusRef.current === "paused" ? "paused" : "draft"',
  ).length - 1
  assert.strictEqual(occurrences, 2, `both save bodies must preserve paused, found ${occurrences}`)
  assert.ok(
    !builderSrc.includes('status: "draft",\n              // N2: the pasted instructions'),
    'the auto-save must no longer hard-code draft over a paused agent',
  )
})

test('S2: Deploy in the builder switches the strip back to active', () => {
  assert.ok(
    builderSrc.includes('setAgentStatusBoth("active")'),
    'a successful Deploy must set the strip to active',
  )
})

test('S2: a draft in the builder gets the Make-live hint, not a button', () => {
  assert.ok(
    builderSrc.includes('Not running yet — press Make live to start it.'),
    'draft strip must explain how to start the agent',
  )
  assert.ok(
    builderSrc.includes('It will not run until you start it again.'),
    'paused strip must say so in plain words',
  )
})

// ── S6 (list): a paused agent still appears ──────────────────────────────

test('S6: the list renders every agent — no status filter feeds it', () => {
  assert.ok(listSrc.includes('agents.map((agent) => {'), 'list must map over all agents')
  assert.ok(
    !/agents\.filter\([^)]*\)\.map/.test(listSrc),
    'no filter may sit between the agents array and the list render',
  )
  assert.ok(
    !listSrc.includes('a.status === "paused" ? null'),
    'a paused agent must never be rendered as nothing',
  )
})

// ── Guard: the analytics toggle this job reuses is shared, not local ────────
// M-2 merged the analytics toggle into the shared module (and fixed its
// silent failure: the page now shows the shared plain-words message).
// This pins the merged shape: no local copy, the page calls the shared
// helper and shows its message, and the flip lives in the module.

test('guard: the analytics Pause/Resume toggle uses the shared helper', () => {
  assert.ok(
    !analyticsSrc.includes('const toggleAgentStatus = async (agent: AnalyticsAgent)'),
    'analytics must no longer define its own toggleAgentStatus',
  )
  assert.ok(
    analyticsSrc.includes('toggleAgentStatus(agent._id, agent.status)'),
    'analytics must call the shared toggleAgentStatus',
  )
  assert.ok(
    analyticsSrc.includes('setError(result.message)'),
    'analytics must show the shared toggle failure in plain words',
  )
  assert.ok(
    statusSrc.includes("if (status === 'active') return 'paused'"),
    'the shared helper must still flip active -> paused',
  )
  assert.ok(
    statusSrc.includes("if (status === 'paused') return 'active'"),
    'the shared helper must still flip paused -> active',
  )
})
