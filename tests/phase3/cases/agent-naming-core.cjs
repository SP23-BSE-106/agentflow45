/**
 * Agent-naming core contract tests (Lane A, agent-naming N1/N3/N5).
 *
 * Fixed behaviour under test:
 * - N1: an explicit name in the prompt wins over the word-bag, in order:
 *   (1) markdown title line, (2) build sentence, (3) called / named /
 *   quoted names. The identity line ("introduce itself as X", "I'm your
 *   X") is a fallback IDENTITY for the greeting, never the agent name.
 *   Precedence: user-typed name > explicit name in prompt > derived name.
 *   A made agent must never stay "Untitled Draft (N)". On Zohaib's
 *   pasted "AI Customer Support Agent – Workflow Instructions" prompt
 *   the name is "AI Customer Support Agent" — NOT "Ai Customer Agent".
 * - N3: a long instruction text is stored as the prompt and drives the
 *   persona: role from the instruction's task words (support + documents
 *   → researcher, even though the prompt also says "classify"), an
 *   explicit greeting quoted in the prompt is used verbatim, and the
 *   systemPrompt carries the whole instructions plus name, role,
 *   greeting, tone, and "never say you are a general assistant".
 * - N5: POST /api/agents never mints "Untitled Draft (N)" when a prompt
 *   exists — it derives the name from the prompt. A caller-supplied
 *   literal "Untitled Draft" (or "Untitled Draft (N)") is treated as
 *   "no name". Existing "Untitled Draft" agents are NOT renamed.
 * - SEC1: name extraction reuses stripSecretsFromText — a pasted key or
 *   URL never lands in a name, greeting, or systemPrompt.
 *
 * The Zohaib prompt below is reconstructed from the fragments quoted in
 * ~/workspace/fypagentflow-audit/agent-naming/CONTRACT.md (title line,
 * build sentence, Node 2 greeting, identity line, node list) — the full
 * pasted text is not stored in the repo. The fake key / URL fragments
 * here are the same obviously-fake sequential-alphabet patterns the
 * agent-identity job used (sk-AbCdEf… / secret.example.com), reused
 * deliberately so the gate's secrets scan sees no new pattern.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/agent-naming-core.cjs
 * Wiring into the full suite is a merge-lane step: add
 *   require('./cases/agent-naming-core.cjs')
 * to tests/phase3/run.cjs (out of this lane's file scope).
 */
'use strict'

// Install the require hook first when run standalone; run.cjs already
// installs it before loading cases, and re-requiring it is a no-op wrap.
require('../hooks.cjs')

const { test, req, readJson, assert, run } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const agents = require('@/app/api/agents/handler')
const {
  derivePersona,
  deriveRole,
  extractExplicitName,
  extractIdentity,
  extractQuotedGreeting,
} = require('@/lib/workflow/persona')
const {
  agentNameFromPrompt,
  isPlaceholderAgentName,
} = require('@/lib/agentName')
const { SYSTEM_PROMPT_MAX_LENGTH } = require('@/lib/agents/validation')

// ── Zohaib's prompt, reconstructed from the contract's fragments ────────

const ZOHAIB_PROMPT = [
  '# AI Customer Support Agent – Workflow Instructions',
  '',
  'Build a fully functional AI Customer Support Agent for AgentFlow.',
  '',
  'Node 1 – Trigger: a customer sends a message in the support chat.',
  'Node 2 – Greeting: "Hello! Welcome to AgentFlow Support. How can I help you today?"',
  'Node 3 – Suggested questions: show four questions drawn from the uploaded documents.',
  'Node 4 – Intent classification: classify each request as billing, refunds, trials, pricing, policies, account, product, technical or unknown.',
  'Node 5 – RAG: search the uploaded documents for the answer and cite the document the answer came from.',
  'Node 6 – Answer: reply in plain words, using only the documents. If the documents do not cover the question, say so plainly instead of guessing.',
  'Node 7 – Loop: keep the conversation going without repeating the greeting.',
  '',
  'Introduce itself as AgentFlow Support. Always cite the document the answer came from, and never say you are a general assistant.',
].join('\n')

const ZOHAIB_GREETING = 'Hello! Welcome to AgentFlow Support. How can I help you today?'

// ── N1: explicit-name extractor ──────────────────────────────────────────

test('naming: Zohaib prompt yields "AI Customer Support Agent"', async () => {
  assert.strictEqual(
    extractExplicitName(ZOHAIB_PROMPT),
    'AI Customer Support Agent',
    'title line, confirmed by the build sentence',
  )
  assert.strictEqual(
    agentNameFromPrompt(ZOHAIB_PROMPT, 'New Agent'),
    'AI Customer Support Agent',
  )
  const persona = derivePersona(ZOHAIB_PROMPT)
  assert.strictEqual(persona.name, 'AI Customer Support Agent')
  assert.notStrictEqual(persona.name, 'Ai Customer Agent')
  assert.ok(!persona.name.includes('Untitled'), 'never an Untitled name')
})

test('naming: title line beats the build sentence', async () => {
  const prompt = [
    '# Shop Helper – Notes for the builder',
    '',
    'Build a fully functional Delivery Tracker Agent for the shop.',
  ].join('\n')
  assert.strictEqual(extractExplicitName(prompt), 'Shop Helper')
  assert.strictEqual(agentNameFromPrompt(prompt, 'New Agent'), 'Shop Helper')
})

test('naming: build sentence when there is no title', async () => {
  assert.strictEqual(
    extractExplicitName('Please build a fully functional AI Customer Support Agent for AgentFlow.'),
    'AI Customer Support Agent',
  )
  assert.strictEqual(
    extractExplicitName('Create a complete support agent for our shop.'),
    'Support Agent',
  )
  // Lowercase "ai" still becomes the acronym "AI", never "Ai".
  assert.strictEqual(
    extractExplicitName('make a faq helper agent that answers questions'),
    'FAQ Helper',
  )
  // The contract order is explicit: the build sentence (step 2) beats
  // a called name (step 3) when both name the agent.
  assert.strictEqual(
    extractExplicitName('Build a Support Agent called "Shop Buddy" for the shop.'),
    'Support Agent',
  )
  // "make an agent that …" names no agent — the word-bag takes over.
  assert.strictEqual(extractExplicitName('make an agent that greets visitors'), null)
  assert.strictEqual(
    agentNameFromPrompt('make an agent that greets visitors', 'New Agent'),
    'Greet Visitor Agent',
  )
  // The old word-bag bug: "build the support bot" is not a name.
  assert.strictEqual(
    agentNameFromPrompt('build the support bot', 'New Agent'),
    'Support Bot',
  )
})

test('naming: called / named / quoted names', async () => {
  assert.strictEqual(
    extractExplicitName('make an agent called "Shop Buddy" that greets visitors'),
    'Shop Buddy Agent',
  )
  assert.strictEqual(
    extractExplicitName('an agent named River Helper for the shop'),
    'River Helper',
  )
  assert.strictEqual(
    extractExplicitName('"Moonlight Assistant" helps with night-shift tickets.'),
    'Moonlight Assistant',
  )
  // A quoted sentence is not a name.
  assert.strictEqual(
    extractExplicitName('the agent should say "greet the user warmly" on arrival'),
    null,
  )
})

test('naming: identity line is a fallback identity, not the name', async () => {
  const prompt = 'Introduce itself as AgentFlow Support and answer questions from the uploaded documents.'
  assert.strictEqual(
    extractExplicitName(prompt),
    null,
    'the identity line must not be mistaken for an explicit name',
  )
  assert.strictEqual(extractIdentity(prompt), 'AgentFlow Support')
  const persona = derivePersona(prompt)
  assert.notStrictEqual(persona.name, 'AgentFlow Support')
  assert.strictEqual(
    persona.greeting,
    'Hello! Welcome to AgentFlow Support. How can I help you today?',
    'the identity shapes the greeting instead',
  )
  assert.strictEqual(
    extractIdentity("I'm your Shop Helper and I greet visitors."),
    'Shop Helper',
  )
})

// ── N3: persona quality for instruction prompts ──────────────────────────

test('persona: instruction prompt drives role, greeting and systemPrompt', async () => {
  assert.ok(ZOHAIB_PROMPT.length > 500, 'fixture must be long enough to prove full instructions are kept')
  const persona = derivePersona(ZOHAIB_PROMPT)
  assert.strictEqual(persona.name, 'AI Customer Support Agent')
  assert.strictEqual(persona.role, 'researcher')
  assert.strictEqual(persona.greeting, ZOHAIB_GREETING)
  assert.ok(persona.systemPrompt.length <= SYSTEM_PROMPT_MAX_LENGTH)
  assert.ok(persona.systemPrompt.includes('AI Customer Support Agent'), 'systemPrompt carries the name')
  assert.ok(persona.systemPrompt.includes('researcher'), 'systemPrompt carries the role')
  assert.ok(persona.systemPrompt.includes(ZOHAIB_GREETING), 'systemPrompt carries the greeting')
  assert.ok(persona.systemPrompt.includes(persona.tone), 'systemPrompt carries the tone')
  assert.ok(
    persona.systemPrompt.includes('Never say you are a general AI assistant'),
    'systemPrompt carries the never-a-general-assistant rule',
  )
  assert.ok(
    persona.systemPrompt.includes('Always cite the document the answer came from'),
    'systemPrompt carries instructions from past the old 500-char cut',
  )
  assert.ok(
    persona.systemPrompt.includes('classify each request as billing'),
    'systemPrompt carries the classification instructions',
  )
})

test('persona: role comes from the instruction task words', async () => {
  // Support + documents → researcher, even though "classify" is a
  // reviewer word too: answering from documents is the dominant task.
  assert.strictEqual(
    deriveRole('classify support requests and answer from the uploaded documents'),
    'researcher',
  )
  assert.strictEqual(
    derivePersona('classify support requests and answer from the uploaded documents').role,
    'researcher',
  )
  // With no document words, classification stays a reviewer job.
  assert.strictEqual(deriveRole('review and approve expense claims'), 'reviewer')
  assert.strictEqual(
    deriveRole('research our competitors and summarise the findings'),
    'researcher',
  )
})

test('persona: quoted greeting wins, identity greeting next, default last', async () => {
  assert.strictEqual(
    extractQuotedGreeting(ZOHAIB_PROMPT),
    ZOHAIB_GREETING,
  )
  assert.strictEqual(
    derivePersona('Greet visitors. The first line is "Hi there! Welcome in, how can I help?"').greeting,
    'Hi there! Welcome in, how can I help?',
  )
  const greeter = derivePersona('make an agent that greets visitors')
  assert.strictEqual(greeter.name, 'Greet Visitor Agent')
  assert.ok(
    greeter.greeting.startsWith("Hello! I'm Greet Visitor Agent,"),
    `default greeting still introduces by name: ${JSON.stringify(greeter.greeting)}`,
  )
  assert.ok(greeter.greeting.includes('greet visitors'), 'default greeting uses the user task words')
})

// ── SEC1: secrets never land in a name, greeting, or systemPrompt ───────

test('naming: pasted key and URL never reach name, greeting, or systemPrompt', async () => {
  const prompt =
    'make an agent called "Shop Buddy", my key is sk-AbCdEfGhIjKlMnOpQrStUvWx0123456789AbCdEf and see https://secret.example.com/hook?token=abc123'
  const persona = derivePersona(prompt)
  assert.strictEqual(persona.name, 'Shop Buddy Agent')
  const joined = [persona.name, persona.greeting, persona.tone, persona.systemPrompt].join('\n')
  assert.ok(!joined.includes('sk-AbCdEfGhIjKlMnOpQrStUvWx'), 'key material must not appear')
  assert.ok(!joined.includes('secret.example.com'), 'a pasted URL must not appear')
  assert.ok(!/https?:\/\//.test(joined), 'no URL at all may appear')
  assert.ok(!persona.name.includes('sk-'), 'the name must never carry a key fragment')
  // A key after the title separator is cut off with the separator text.
  assert.strictEqual(
    extractExplicitName('# Shop Buddy – key sk-AbCdEfGhIjKlMnOpQrStUvWx0123456789AbCdEf'),
    'Shop Buddy Agent',
  )
  assert.strictEqual(
    agentNameFromPrompt('# Shop Buddy – key sk-AbCdEfGhIjKlMnOpQrStUvWx0123456789AbCdEf', 'New Agent'),
    'Shop Buddy Agent',
  )
})

// ── N5: server guard ─────────────────────────────────────────────────────

test('naming: placeholder names are "no name"', async () => {
  for (const placeholder of ['Untitled Draft', 'Untitled Draft (2)', 'Untitled Draft (11)', 'untitled draft']) {
    assert.ok(isPlaceholderAgentName(placeholder), `${JSON.stringify(placeholder)} must be a placeholder`)
  }
  for (const real of ['Shop Buddy', 'Untitled Drafts', 'Draft Helper', 'AI Customer Support Agent']) {
    assert.ok(!isPlaceholderAgentName(real), `${JSON.stringify(real)} must not be a placeholder`)
  }
})

async function seedTrialUser() {
  jwtFake.__setToken('tok-user-a')
  await dbFake.__db.collection('users').insertOne({
    _id: new ObjectId(jwtFake.USER_A_ID),
    email: 'a@example.com',
    subscriptionPlan: 'free_trial',
    subscriptionStatus: 'trialing',
    trialEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
  })
}

async function postAgent(body) {
  const res = await agents.POST(
    req('http://localhost:3000/api/agents', { body }),
  )
  return { res, body: await readJson(res) }
}

test('server: POST never mints "Untitled Draft (N)" when a prompt exists', async () => {
  await seedTrialUser()
  const { res, body } = await postAgent({
    name: 'Untitled Draft',
    prompt: ZOHAIB_PROMPT,
    autoName: true,
  })
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.name, 'AI Customer Support Agent')
  assert.ok(!body.name.includes('Untitled'), 'stored name must not be Untitled')
  const stored = dbFake.__dump('agents')[0]
  assert.strictEqual(stored.name, 'AI Customer Support Agent')
  assert.strictEqual(stored.prompt, ZOHAIB_PROMPT)
})

test('server: prompt alone, no name, still derives a name', async () => {
  await seedTrialUser()
  const { res, body } = await postAgent({
    prompt: 'make an agent that greets visitors',
    autoName: true,
  })
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.name, 'Greet Visitor Agent')
})

test('server: user-typed name beats the explicit name in the prompt', async () => {
  await seedTrialUser()
  const { res, body } = await postAgent({
    name: 'Shop Buddy',
    prompt: ZOHAIB_PROMPT,
  })
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.name, 'Shop Buddy')
})

test('server: numbered placeholder is also "no name"', async () => {
  await seedTrialUser()
  const { res, body } = await postAgent({
    name: 'Untitled Draft (3)',
    prompt: 'make an agent that greets visitors',
    autoName: true,
  })
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.name, 'Greet Visitor Agent')
})

test('server: no prompt and no name still saves under "New Agent", never Untitled', async () => {
  await seedTrialUser()
  const { res, body } = await postAgent({ name: 'Untitled Draft', autoName: true })
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.name, 'New Agent')
  // …but a non-autosave caller with nothing to derive from gets a 400,
  // not a placeholder agent.
  const refused = await postAgent({ name: 'Untitled Draft' })
  assert.strictEqual(refused.res.status, 400, JSON.stringify(refused.body))
  assert.strictEqual(refused.body.error, 'name is required')
})

test('server: existing "Untitled Draft" agents are NOT renamed', async () => {
  await seedTrialUser()
  await dbFake.__db.collection('agents').insertOne({
    _id: new ObjectId(),
    userId: jwtFake.USER_A_ID,
    name: 'Untitled Draft (5)',
    nameNormalized: 'untitled draft (5)',
    description: 'Auto-saved draft from the visual builder.',
    prompt: '',
    workflow: null,
    status: 'draft',
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const { res, body } = await postAgent({
    name: 'Untitled Draft',
    prompt: 'make an agent that greets visitors',
    autoName: true,
  })
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  assert.strictEqual(body.name, 'Greet Visitor Agent')
  const all = dbFake.__dump('agents')
  const legacy = all.find((agent) => agent.name === 'Untitled Draft (5)')
  assert.ok(legacy, 'the pre-existing Untitled agent must still exist')
  assert.strictEqual(legacy.prompt, '', 'its stored prompt must be untouched')
})

if (require.main === module) {
  run()
}
