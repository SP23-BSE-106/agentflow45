/**
 * Agent identity for EXISTING agents (Lane C, agent-identity A1/A2, R2).
 *
 * Fixed behaviour under test:
 * - PATCH /api/agents/[id] { systemPrompt, role } persists both fields,
 *   and GET returns them — so an agent saved long ago with systemPrompt ""
 *   (the live shape: "Untitled Draft (5)" has prompt "" and systemPrompt "")
 *   can be given a persona from the agents page and keep it.
 * - validateAgentFields accepts a valid systemPrompt + role and rejects a
 *   bad role and an over-long systemPrompt, naming the allowed roles.
 * - The persona display rule: a stored systemPrompt with real words shows
 *   as "saved"; empty, missing, or whitespace-only shows as "empty", and
 *   the page shows the plain-words note instead of a blank box.
 * - No new API route was added for this lane (route count stays 17).
 *
 * Coverage note (stated honestly): these are unit + handler tests through
 * the phase-3 harness/fakes (no live LLM, no server, no browser). The
 * React rendering of the persona section itself — the note, the textarea,
 * the role picker, the Save button — cannot be required in node, so it is
 * pinned here by static source assertions (exact copy string, the picker
 * built from AGENT_ROLES, the PATCH fetch) and by the merge gate's live
 * proofs. The display rule is implemented as a pure function in the page
 * (personaDisplayState) and mirrored verbatim below as the pinned spec;
 * the static assertions tie the two together (the page source must contain
 * the same rule body and the same empty-state string).
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/agent-identity-existing.cjs
 * Wiring into the full suite is a merge-lane step: add
 *   require('./cases/agent-identity-existing.cjs')
 * to tests/phase3/run.cjs (out of this lane's file scope).
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const { test, req, readJson, assert, run } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const { AGENT_ROLES, SYSTEM_PROMPT_MAX_LENGTH, validateAgentFields } = require('@/lib/agents/validation')
const agentById = require('@/app/api/agents/[id]/handler')

const REPO_ROOT = path.resolve(__dirname, '../../..')
const PAGE_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'src/app/dashboard/agents/page.tsx'),
  'utf8',
)
const HANDLER_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'src/app/api/agents/[id]/handler.ts'),
  'utf8',
)

// ── The pinned display rule ──────────────────────────────────────────────
// Mirrors personaDisplayState in src/app/dashboard/agents/page.tsx
// verbatim: a persona counts as saved only when the stored systemPrompt
// carries real words.
function personaDisplayState(systemPrompt) {
  return systemPrompt && systemPrompt.trim() ? 'saved' : 'empty'
}

const PERSONA_EMPTY_NOTE =
  'No persona saved yet — this agent answers from your description until you add one.'

// ── Validation: systemPrompt + role accepted, bad input refused ──────────

test('C1: validateAgentFields accepts a valid systemPrompt and role', () => {
  const result = validateAgentFields({
    systemPrompt: 'You are a friendly shop helper. Greet visitors by name.',
    role: 'researcher',
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
  assert.strictEqual(
    result.fields.systemPrompt,
    'You are a friendly shop helper. Greet visitors by name.',
  )
  assert.strictEqual(result.fields.role, 'researcher')
})

test('C2: validateAgentFields rejects a bad role and names the allowed roles', () => {
  // Empty role is an explicit clear (persona job removable), not a bad role.
  const cleared = validateAgentFields({ role: '' })
  assert.strictEqual(cleared.ok, true, JSON.stringify(cleared.errors))
  assert.ok(!cleared.fields.role, 'cleared role must be empty')
  for (const badRole of ['superuser', 'admin', 123, 'fact-checker']) {
    const result = validateAgentFields({ role: badRole })
    assert.strictEqual(result.ok, false, `role ${JSON.stringify(badRole)} must be rejected`)
    assert.ok(result.errors.length >= 1, 'a bad role must produce an error')
    assert.ok(
      result.errors.join(' ').includes('role must be one of:'),
      `bad-role error must name the allowed roles, got: ${result.errors.join(' ')}`,
    )
    assert.ok(!('role' in result.fields), 'a rejected role must not land in fields')
    for (const allowed of AGENT_ROLES) {
      assert.ok(
        result.errors.join(' ').includes(allowed),
        `bad-role error must list ${allowed}`,
      )
    }
  }
})

test('C3: every AGENT_ROLES value passes validation', () => {
  for (const role of AGENT_ROLES) {
    const result = validateAgentFields({ role })
    assert.strictEqual(result.ok, true, `role ${role} must be accepted: ${JSON.stringify(result.errors)}`)
    assert.strictEqual(result.fields.role, role)
  }
})

test('C4: validateAgentFields rejects an over-long systemPrompt', () => {
  const tooLong = 'x'.repeat(SYSTEM_PROMPT_MAX_LENGTH + 1)
  const result = validateAgentFields({ systemPrompt: tooLong })
  assert.strictEqual(result.ok, false, 'an over-long systemPrompt must be rejected')
  assert.ok(result.errors.join(' ').includes(String(SYSTEM_PROMPT_MAX_LENGTH)))
  assert.ok(!('systemPrompt' in result.fields))
})

test('C5: absent fields stay absent — PATCH only touches what was sent', () => {
  const result = validateAgentFields({ systemPrompt: 'Be kind.' })
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
  assert.deepStrictEqual(Object.keys(result.fields), ['systemPrompt'])
})

// ── PATCH round-trip: the existing-agent persona save ────────────────────

async function seedLegacyAgent() {
  jwtFake.__setToken('tok-user-a')
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Untitled Draft (5)',
    // The live shape: saved with an empty prompt and no persona at all.
    prompt: '',
    systemPrompt: '',
    status: 'draft',
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return agentId.toHexString()
}

test('C6: PATCH { systemPrompt, role } persists, and GET returns both', async () => {
  const agentId = await seedLegacyAgent()
  const patched = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId}`, {
      method: 'PATCH',
      body: {
        systemPrompt: 'You are a friendly shop helper. Greet visitors by name.',
        role: 'researcher',
      },
    }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const patchBody = await readJson(patched)
  assert.strictEqual(patched.status, 200, JSON.stringify(patchBody))
  const stored = dbFake.__dump('agents')[0]
  assert.strictEqual(
    stored.systemPrompt,
    'You are a friendly shop helper. Greet visitors by name.',
    'systemPrompt must be stored',
  )
  assert.strictEqual(stored.role, 'researcher', 'role must be stored')

  const got = await agentById.GET(
    req(`http://localhost:3000/api/agents/${agentId}`, { method: 'GET' }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const gotBody = await readJson(got)
  assert.strictEqual(got.status, 200, JSON.stringify(gotBody))
  assert.strictEqual(gotBody.systemPrompt, 'You are a friendly shop helper. Greet visitors by name.')
  assert.strictEqual(gotBody.role, 'researcher')
})

test('C7: PATCH with a bad role is refused (400) and nothing is stored', async () => {
  const agentId = await seedLegacyAgent()
  const patched = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId}`, {
      method: 'PATCH',
      body: { systemPrompt: 'Be kind.', role: 'superuser' },
    }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const patchBody = await readJson(patched)
  assert.strictEqual(patched.status, 400, JSON.stringify(patchBody))
  assert.ok(
    String(patchBody.error).includes('role must be one of:'),
    `the 400 must name the allowed roles, got: ${JSON.stringify(patchBody)}`,
  )
  const stored = dbFake.__dump('agents')[0]
  assert.strictEqual(stored.systemPrompt, '', 'a refused PATCH must not store the persona')
  assert.ok(!('role' in stored) || stored.role === undefined, 'a refused PATCH must not store the role')
})

test('C8: PATCH { systemPrompt: "" } clears the persona back to empty', async () => {
  const agentId = await seedLegacyAgent()
  await dbFake.__db
    .collection('agents')
    .updateOne(
      { _id: new ObjectId(agentId) },
      { $set: { systemPrompt: 'Old persona words.', role: 'writer' } },
    )
  const patched = await agentById.PATCH(
    req(`http://localhost:3000/api/agents/${agentId}`, {
      method: 'PATCH',
      body: { systemPrompt: '' },
    }),
    { params: Promise.resolve({ id: agentId }) },
  )
  const patchBody = await readJson(patched)
  assert.strictEqual(patched.status, 200, JSON.stringify(patchBody))
  const stored = dbFake.__dump('agents')[0]
  assert.strictEqual(stored.systemPrompt, '', 'clearing must store the empty persona')
  assert.strictEqual(stored.role, 'writer', 'clearing the persona must not touch the role')
})

// ── Display rule: empty state vs stored state ───────────────────────────

test('C9: display rule — empty, missing, and whitespace-only are "empty"', () => {
  assert.strictEqual(personaDisplayState(''), 'empty')
  assert.strictEqual(personaDisplayState(undefined), 'empty')
  assert.strictEqual(personaDisplayState(null), 'empty')
  assert.strictEqual(personaDisplayState('   '), 'empty')
  assert.strictEqual(personaDisplayState('\n\t '), 'empty')
})

test('C10: display rule — real words are "saved"', () => {
  assert.strictEqual(personaDisplayState('Be kind.'), 'saved')
  assert.strictEqual(personaDisplayState('  Be kind.  '), 'saved')
})

// ── Static pins: the page really carries the section ────────────────────
// The React page cannot be required in node, so these assertions pin the
// wiring that the handler tests above cannot see: the exact empty-state
// copy, the same display-rule body, the role picker built from
// AGENT_ROLES, and the PATCH save against the existing endpoint.

test('C11: page shows the plain-words empty note, never a blank box', () => {
  assert.ok(
    PAGE_SRC.includes(PERSONA_EMPTY_NOTE),
    'page.tsx must contain the exact empty-state note',
  )
  assert.ok(
    PAGE_SRC.includes('personaDisplayState(agent.systemPrompt)'),
    'the page must decide empty vs saved from the stored systemPrompt',
  )
  assert.ok(
    PAGE_SRC.includes("systemPrompt && systemPrompt.trim() ? \"saved\" : \"empty\""),
    'the page rule body must match the pinned spec verbatim',
  )
})

test('C12: page edits via the existing PATCH endpoint with a role picker', () => {
  assert.ok(
    PAGE_SRC.includes('method: "PATCH"') && PAGE_SRC.includes('/api/agents/${agent._id}'),
    'the persona save must PATCH /api/agents/[id]',
  )
  assert.ok(
    PAGE_SRC.includes('AGENT_ROLES.map'),
    'the role picker must offer exactly the AGENT_ROLES values',
  )
  assert.ok(
    PAGE_SRC.includes('import { AGENT_ROLES } from "@/lib/agents/validation"'),
    'the picker must read its roles from validation, not a copy of the list',
  )
  assert.ok(
    PAGE_SRC.includes('aria-label="How this agent should act"'),
    'the persona textarea must be labelled in plain words',
  )
  assert.ok(
    !PAGE_SRC.includes('console.log'),
    'the page must never log the persona text',
  )
})

test('C13: handler allows systemPrompt and role through both gates', () => {
  const allowedLine = HANDLER_SRC.split('\n').find((line) => line.includes('const allowed ='))
  assert.ok(allowedLine, 'handler must have its allowed-update list')
  assert.ok(allowedLine.includes("'role'"), 'role must be in the allowed-update list')
  assert.ok(allowedLine.includes("'systemPrompt'"), 'systemPrompt must be in the allowed-update list')
  const writableBlock = HANDLER_SRC.slice(
    HANDLER_SRC.indexOf('const writable = new Set('),
    HANDLER_SRC.indexOf('])', HANDLER_SRC.indexOf('const writable = new Set(')),
  )
  assert.ok(writableBlock.includes("'role'"), 'role must pass the writable gate')
  assert.ok(writableBlock.includes("'systemPrompt'"), 'systemPrompt must pass the writable gate')
})

// ── No new API route for this lane ───────────────────────────────────────
// AF-011/AF-012 added exactly two route files (the integrations list
// route and the per-provider connect/status route), so the count is 19.
// AF-020 adds exactly one route file (the billing summary route), so the
// count is 20. AF-015 (teams catch-all) and AF-017 (analytics) add one
// each, so the count is 22. AF-016 adds exactly two more — one catch-all
// each for /api/knowledge and /api/memory — so the count is 24. Any
// further route needs this number updated deliberately, with the Vercel
// function budget checked — it is not a number to bump silently.
// (Merge-2 §8: the Hobby 12-function budget was already breached at 19;
// folding is a dedicated follow-up.)
// AF-019 deliberately adds one route file (templates catch-all, 24 → 25);
// the folding pass still owes the whole budget.
// VERCEL FOLD (2026-11-28): all 25 route files folded into the single
// `/api/[[...path]]` dispatcher (25 → 1), so the Hobby 12-function budget
// is met — the count below is now 1, and any new route file must update
// this number deliberately with the budget re-checked.

function countRouteFiles(dir) {
  let count = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) count += countRouteFiles(full)
    else if (entry.name === 'route.ts') count += 1
  }
  return count
}

test('C14: API route count stays 1 — single /api/[[...path]] dispatcher', () => {
  const count = countRouteFiles(path.join(REPO_ROOT, 'src/app/api'))
  assert.strictEqual(count, 1, `expected 1 API route file, found ${count}`)
})

if (require.main === module) {
  run()
}
