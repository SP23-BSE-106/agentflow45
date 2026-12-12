/**
 * Agent-naming Job 1, Lane B — builder paths.
 *
 * What is covered (N2, R1, R2, N1-precedence on the builder path):
 * - S1–S12 (structural): the edited builder page consumes the persona
 *   /api/agents/generate returns, sends prompt + systemPrompt + role on
 *   auto-save POST create AND PATCH update (and on manual Save Draft,
 *   which shares the same bodies), stores prompt + persona in guest
 *   drafts, shows the derived persona for review/edit before the first
 *   save, and derives a persona for a template pick that arrives via
 *   the guest handoff.
 * - H1–H7 (behavioural): the page's own pure naming/prompt helpers,
 *   extracted from src/app/workflow-builder/page.tsx and run in plain
 *   node — user-typed name > persona name > "Untitled Draft", the
 *   MAX_PROMPT_CHARS cap, and the PATCH rename-only-to-repair rule.
 * - L1–L5 (behavioural): the persona the builder consumes — derived
 *   from a template prompt it is whole (name, role, greeting, tone,
 *   systemPrompt); a pasted key or URL never survives into it (SEC1);
 *   the guest store round-trips prompt + persona; MAX_PROMPT_CHARS is
 *   40000.
 *
 * What is NOT covered here, honestly: clicking Build / Save in a real
 * browser, the review panel rendering itself, and the live server
 * round-trip (POST/PATCH bodies against a real /api/agents) — those are
 * the coordinator's live proofs. What is proven here is that the page
 * builds exactly the bodies and the state those proofs will exercise.
 *
 * Registration (run.cjs — NOT edited by this lane; merge step adds it):
 *   require('./cases/agent-naming-builder.cjs')
 */
'use strict'

const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const { test, assert } = require('../harness.cjs')

const { derivePersona, isAgentPersona } = require('@/lib/workflow/persona')
const { MAX_PROMPT_CHARS } = require('@/lib/inputLimits')

const REPO_ROOT = path.join(__dirname, '..', '..', '..')
const PAGE_PATH = path.join(REPO_ROOT, 'src', 'app', 'workflow-builder', 'page.tsx')
const GUEST_PATH = path.join(REPO_ROOT, 'src', 'lib', 'guestWorkflow.ts')

const pageSrc = fs.readFileSync(PAGE_PATH, 'utf8')

// ── Extract the page's pure helpers and run the real shipped code ────────
// The helpers are plain function declarations with their closing brace at
// column 0, so the first "\n}\n" after the declaration is the end of the
// function. TypeScript strips the annotations; MAX_PROMPT_CHARS is the
// real constant from the repo, not a copy.

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start !== -1, `helper ${name} not found in page.tsx`)
  const end = src.indexOf('\n}\n', start)
  assert.ok(end !== -1, `helper ${name} has no closing brace at column 0`)
  return src.slice(start, end + 3)
}

function loadPageHelpers() {
  const names = ['isUntitledAgentName', 'resolveBuilderAgentName', 'capBuilderPrompt', 'shouldSendNameOnUpdate']
  const helperSrc = names.map((name) => extractFunction(pageSrc, name)).join('\n\n')
  const compiled = ts.transpileModule(
    `const MAX_PROMPT_CHARS = ${MAX_PROMPT_CHARS};\n${helperSrc}\nmodule.exports = { ${names.join(', ')} };\n`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', compiled)(mod, mod.exports, require)
  return mod.exports
}

const pageHelpers = loadPageHelpers()

// guestWorkflow.ts has no imports, so it transpiles standalone.
function loadGuestWorkflowLib() {
  const src = fs.readFileSync(GUEST_PATH, 'utf8')
  const compiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', compiled)(mod, mod.exports, require)
  return mod.exports
}

function memoryStorage() {
  const store = new Map()
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, value)
    },
    removeItem: (key) => {
      store.delete(key)
    },
  }
}

// ── S: structural — the edited page wires the identity through ───────────

test('S1: fetchGeneratedWorkflow consumes the returned persona instead of discarding it', () => {
  assert.ok(pageSrc.includes('isAgentPersona(data?.persona)'), 'page never checks data.persona')
  assert.ok(
    pageSrc.includes('return { mapped: mapWorkflowToCanvas(workflow), persona }'),
    'fetchGeneratedWorkflow does not return the persona with the mapped workflow',
  )
})

test('S2: generate (merge) and rebuild both store the persona as the agent identity', () => {
  const hits = pageSrc.match(/setBuilderIdentity\(prompt, persona\)/g) || []
  assert.strictEqual(hits.length, 2, `expected 2 setBuilderIdentity(prompt, persona) calls, found ${hits.length}`)
})

test('S3: the identity save fields carry prompt + systemPrompt + role', () => {
  assert.ok(pageSrc.includes('fields.prompt = capped'), 'prompt is not set on the save fields')
  assert.ok(pageSrc.includes('fields.systemPrompt = persona.systemPrompt'), 'systemPrompt is not set on the save fields')
  assert.ok(pageSrc.includes('fields.role = persona.role'), 'role is not set on the save fields')
  assert.ok(pageSrc.includes('fields.name = resolvedName'), 'name is not set on the save fields')
})

test('S4: auto-save AND manual save spread the identity fields on both POST and PATCH', () => {
  const hits = pageSrc.match(/\.\.\.identityFields/g) || []
  assert.strictEqual(hits.length, 4, `expected 4 ...identityFields spreads (2 save paths x POST/PATCH), found ${hits.length}`)
})

test('S5: no save body sends an empty prompt any more', () => {
  const hits = pageSrc.match(/prompt: ""/g) || []
  assert.strictEqual(hits.length, 1, `expected exactly 1 prompt: "" (the empty initial identity), found ${hits.length}`)
  const at = pageSrc.indexOf('prompt: ""')
  assert.ok(
    pageSrc.slice(at, at + 80).includes('persona: null'),
    'the single prompt: "" is not the identityRef initializer',
  )
})

test('S6: both guest save paths store prompt + persona via buildGuestStore', () => {
  const hits = pageSrc.match(/saveGuestWorkflow\(buildGuestStore\(\)\)/g) || []
  assert.strictEqual(hits.length, 2, `expected 2 saveGuestWorkflow(buildGuestStore()) calls, found ${hits.length}`)
  assert.ok(pageSrc.includes('prompt: capBuilderPrompt(prompt)'), 'guest store does not cap the stored prompt')
  assert.ok(pageSrc.includes('...(persona ? { persona } : {})'), 'guest store does not carry the persona')
})

test('S7: the builder shows the derived persona for review/edit before the first save', () => {
  assert.ok(pageSrc.includes('{builderPersona && ('), 'review panel is not gated on builderPersona')
  for (const id of ['builder-persona-name', 'builder-persona-role', 'builder-persona-greeting', 'builder-persona-system-prompt']) {
    assert.ok(pageSrc.includes(`id="${id}"`), `review panel has no ${id} field`)
  }
  assert.ok(pageSrc.includes('patchBuilderPersona({ name:'), 'name field does not edit the persona')
  assert.ok(pageSrc.includes('patchBuilderPersona({ systemPrompt:'), 'instructions field does not edit the persona')
})

test('S8: a guest draft with a prompt but no persona (template pick) gets one derived', () => {
  assert.ok(pageSrc.includes('derivePersona(storedGuest.prompt)'), 'guest load does not derive a persona from the stored prompt')
  assert.ok(pageSrc.includes('isAgentPersona(storedGuest.persona)'), 'guest load does not restore a stored persona')
})

test('S9: opening a saved agent restores its stored prompt + persona', () => {
  assert.ok(pageSrc.includes('personaFromStoredAgent(agent'), 'agent load does not rebuild the persona from the stored record')
  assert.ok(pageSrc.includes('systemPrompt: systemPrompt || base.systemPrompt'), 'stored systemPrompt does not win in the restore')
})

test('S10: PATCH sends a name only to repair an Untitled placeholder', () => {
  assert.ok(
    pageSrc.includes('shouldSendNameOnUpdate(loadedAgentNameRef.current'),
    'PATCH name rule does not consult the stored name',
  )
})

test('S11: editing the persona in the review panel schedules an auto-save', () => {
  assert.ok(pageSrc.includes('}, [nodes, edges, builderPersona]);'), 'auto-save effect does not re-run on persona edits')
})

test('S12: a PATCH rename collision retries once without the name', () => {
  assert.ok(pageSrc.includes('res.status === 409'), 'no 409 retry in the save sender')
  assert.ok(pageSrc.includes('delete withoutName.name'), 'the 409 retry does not drop the name')
})

// ── H: the page's own naming / prompt helpers, run for real ──────────────

test('H1: user-typed name wins over the persona name', () => {
  assert.strictEqual(pageHelpers.resolveBuilderAgentName('Shop Buddy', 'Greet Visitor Agent'), 'Shop Buddy')
})

test('H2: persona name is used when nothing was typed', () => {
  assert.strictEqual(pageHelpers.resolveBuilderAgentName('', 'Greet Visitor Agent'), 'Greet Visitor Agent')
  assert.strictEqual(pageHelpers.resolveBuilderAgentName('   ', 'Greet Visitor Agent'), 'Greet Visitor Agent')
})

test('H3: a literal "Untitled Draft" in the URL counts as no typed name', () => {
  assert.strictEqual(pageHelpers.resolveBuilderAgentName('Untitled Draft', 'Greet Visitor Agent'), 'Greet Visitor Agent')
  assert.strictEqual(pageHelpers.resolveBuilderAgentName('Untitled Draft (11)', 'Greet Visitor Agent'), 'Greet Visitor Agent')
})

test('H4: with no name from anywhere the placeholder is the last resort only', () => {
  assert.strictEqual(pageHelpers.resolveBuilderAgentName('', null), 'Untitled Draft')
  assert.strictEqual(pageHelpers.resolveBuilderAgentName('', '  '), 'Untitled Draft')
})

test('H5: the stored prompt is capped at MAX_PROMPT_CHARS', () => {
  assert.strictEqual(MAX_PROMPT_CHARS, 40000)
  assert.strictEqual(pageHelpers.capBuilderPrompt('x'.repeat(41000)).length, 40000)
  assert.strictEqual(pageHelpers.capBuilderPrompt('short prompt'), 'short prompt')
  assert.strictEqual(pageHelpers.capBuilderPrompt(''), '')
})

test('H6: PATCH renames only to repair an Untitled placeholder', () => {
  const { shouldSendNameOnUpdate } = pageHelpers
  assert.strictEqual(shouldSendNameOnUpdate('Untitled Draft (11)', 'Greet Visitor Agent'), true)
  assert.strictEqual(shouldSendNameOnUpdate('Untitled Draft', 'Greet Visitor Agent'), true)
  assert.strictEqual(shouldSendNameOnUpdate(null, 'Greet Visitor Agent'), true)
  assert.strictEqual(shouldSendNameOnUpdate('Shop Buddy', 'Greet Visitor Agent'), false)
  assert.strictEqual(shouldSendNameOnUpdate('Untitled Draft (11)', null), false)
  assert.strictEqual(shouldSendNameOnUpdate('Untitled Draft (11)', '  '), false)
})

test('H7: placeholder detection covers the numbered variants only', () => {
  const { isUntitledAgentName } = pageHelpers
  assert.strictEqual(isUntitledAgentName(''), true)
  assert.strictEqual(isUntitledAgentName(null), true)
  assert.strictEqual(isUntitledAgentName('Untitled Draft'), true)
  assert.strictEqual(isUntitledAgentName('Untitled Draft (11)'), true)
  assert.strictEqual(isUntitledAgentName('Shop Buddy'), false)
  assert.strictEqual(isUntitledAgentName('Untitled Drafts'), false)
})

// ── L: the persona the builder consumes ──────────────────────────────────

const TEMPLATE_PROMPT =
  'Create a customer support agent that reads uploaded documents, works out what the customer wants, ' +
  'looks in your files for the answer, and drafts a personal reply.'

test('L1: a template prompt derives a whole persona (template pick leg)', () => {
  const persona = derivePersona(TEMPLATE_PROMPT)
  assert.ok(isAgentPersona(persona), 'derived persona fails the shape check')
  assert.ok(persona.name && !persona.name.startsWith('Untitled'), `no usable name: ${persona.name}`)
  assert.strictEqual(persona.role, 'researcher')
  assert.ok(persona.greeting.includes(persona.name), 'greeting does not name the agent')
  assert.ok(persona.tone, 'no tone derived')
  assert.ok(persona.systemPrompt.includes('Never say you are a general AI assistant'), 'systemPrompt lacks the identity line')
  assert.ok(persona.systemPrompt.length > 100, 'systemPrompt is suspiciously short')
})

test('L2: a long instruction prompt derives a whole persona, never Untitled', () => {
  const prompt =
    '# AI Customer Support Agent – Workflow Instructions\n' +
    'Build a fully functional AI Customer Support Agent for AgentFlow. ' +
    'Introduce itself as AgentFlow Support. Greet the user warmly and answer questions from the documents. ' +
    'When a question is not in the documents, say so plainly instead of guessing.'
  const persona = derivePersona(prompt)
  assert.ok(isAgentPersona(persona), 'derived persona fails the shape check')
  assert.ok(persona.name && !persona.name.startsWith('Untitled'), `no usable name: ${persona.name}`)
  assert.ok(persona.systemPrompt.length > 100, 'systemPrompt does not carry the instructions')
})

test('L3: SEC1 — a pasted key or URL never lands in a name, greeting, or systemPrompt', () => {
  // Built from parts so no key-shaped literal sits in this file.
  const fakeKey = ['sk', 'testkey', '0123456789abcdef'].join('-')
  const prompt =
    `Make a support agent that answers from documents. My key is ${fakeKey} ` +
    'and the docs live at https://example.invalid/support-page — use them.'
  const persona = derivePersona(prompt)
  for (const [field, value] of Object.entries(persona)) {
    assert.ok(!value.includes('testkey'), `${field} leaks the pasted key fragment`)
    assert.ok(!value.includes('0123456789abcdef'), `${field} leaks the pasted key fragment`)
    assert.ok(!value.includes('example.invalid'), `${field} leaks the pasted URL`)
    assert.ok(!value.includes('https://'), `${field} leaks a URL`)
  }
})

test('L4: the guest store round-trips prompt + persona', () => {
  const { saveGuestWorkflow, readGuestWorkflow } = loadGuestWorkflowLib()
  const storage = memoryStorage()
  const persona = derivePersona('make an agent that greets visitors')
  const workflow = {
    nodes: [{ id: 't', name: 'Start', type: 'trigger', description: '', config: {}, position: { x: 0, y: 0 } }],
    edges: [],
  }
  assert.strictEqual(
    saveGuestWorkflow({ workflow, name: persona.name, prompt: 'make an agent that greets visitors', persona }, storage),
    true,
  )
  const stored = readGuestWorkflow(storage)
  assert.ok(stored, 'guest draft did not round-trip')
  assert.strictEqual(stored.prompt, 'make an agent that greets visitors')
  assert.deepStrictEqual(stored.persona, persona)
  assert.strictEqual(stored.name, persona.name)
})

test('L5: MAX_PROMPT_CHARS is 40000', () => {
  assert.strictEqual(MAX_PROMPT_CHARS, 40000)
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}
