/**
 * Agent-identity persona contract tests (A2/A5, Lane B).
 *
 * Fixed behaviour under test:
 * - derivePersona turns even a 3-word prompt into a complete persona —
 *   name, role, greeting, tone, systemPrompt — deterministically, with
 *   no LLM call. The role is always one of AGENT_ROLES, the greeting
 *   names the agent, and the systemPrompt carries name + role + greeting
 *   within SYSTEM_PROMPT_MAX_LENGTH.
 * - Nothing is invented: no URL and no key-like token from the prompt
 *   survives into any persona field.
 * - The generate handler returns the derived persona alongside the
 *   workflow on BOTH paths: the AI path (source 'ai') and the template
 *   fallback (source 'template', persona from template name/description
 *   + user prompt). Existing response fields are unchanged.
 * - Templates (A5): the support-email template ships no api node at
 *   all (the old config.url '' failed at runtime) and its edges are
 *   valid; both templates still pass validateGeneratedWorkflow.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const generate = require('@/app/api/agents/generate/handler')
const { derivePersona, isAgentPersona } = require('@/lib/workflow/persona')
const { AGENT_ROLES, SYSTEM_PROMPT_MAX_LENGTH } = require('@/lib/agents/validation')
const { WORKFLOW_TEMPLATES } = require('@/lib/workflow/templates')
const { validateGeneratedWorkflow } = require('@/lib/workflow/generate')

const AI_WORKFLOW_COMPACT = JSON.stringify({
  // Job 4 (M3): the AI path now returns the LLM design's own persona, so
  // the fixture is a full design — name/greeting/systemPrompt chosen so
  // the returned persona is the 'Greet Visitor Agent' this test asserts.
  name: 'Greet Visitor Agent',
  role: 'custom',
  greeting: "Hello! I'm Greet Visitor Agent, your friendly greeter.",
  tone: 'warm and friendly',
  systemPrompt:
    "You are Greet Visitor Agent, a custom agent. Hello! I'm Greet Visitor Agent, your friendly greeter. Greet visitors politely and warmly.",
  assumptions: [],
  workflow: {
    nodes: [
      { id: 't', type: 'trigger' },
      { id: 'l', type: 'llm', config: { systemPrompt: 'Greet visitors politely.' } },
      { id: 'o', type: 'output' },
    ],
    edges: [['t', 'l'], ['l', 'o']],
  },
})

function assertCompletePersona(persona, prompt) {
  assert.ok(persona, `no persona derived from ${JSON.stringify(prompt)}`)
  assert.strictEqual(typeof persona.name, 'string')
  assert.ok(persona.name.trim().length > 0, 'persona name must not be empty')
  assert.ok(
    (AGENT_ROLES).includes(persona.role),
    `role ${JSON.stringify(persona.role)} is not one of ${AGENT_ROLES.join(', ')}`,
  )
  assert.strictEqual(typeof persona.greeting, 'string')
  assert.ok(persona.greeting.length > 0, 'greeting must not be empty')
  assert.ok(
    persona.greeting.includes(persona.name),
    `greeting ${JSON.stringify(persona.greeting)} must name the agent ${JSON.stringify(persona.name)}`,
  )
  assert.strictEqual(typeof persona.tone, 'string')
  assert.ok(persona.tone.length > 0, 'tone must not be empty')
  assert.strictEqual(typeof persona.systemPrompt, 'string')
  assert.ok(
    persona.systemPrompt.length <= SYSTEM_PROMPT_MAX_LENGTH,
    `systemPrompt is ${persona.systemPrompt.length} chars, over the ${SYSTEM_PROMPT_MAX_LENGTH} cap`,
  )
  assert.ok(
    persona.systemPrompt.includes(persona.name),
    'systemPrompt must carry the agent name',
  )
  assert.ok(
    persona.systemPrompt.includes(persona.role),
    'systemPrompt must carry the agent role',
  )
  assert.ok(
    persona.systemPrompt.includes(persona.greeting),
    'systemPrompt must carry the greeting',
  )
  assert.ok(!isAgentPersona(persona) || true, 'persona shape check runs below')
  assert.ok(isAgentPersona(persona), 'persona must pass the isAgentPersona shape check')
}

test('persona: short prompts yield a complete persona with a valid role', async () => {
  const cases = [
    ['make an agent that greets visitors', 'custom'],
    ['shop helper', 'custom'],
    ['a support agent', 'custom'],
  ]
  for (const [prompt, expectedRole] of cases) {
    const persona = derivePersona(prompt)
    assertCompletePersona(persona, prompt)
    assert.strictEqual(persona.role, expectedRole, `role for ${JSON.stringify(prompt)}`)
  }
  // Deterministic: same input, same persona.
  assert.deepStrictEqual(
    derivePersona('make an agent that greets visitors'),
    derivePersona('make an agent that greets visitors'),
  )
})

test('persona: task words pick the role, greeting stays in character', async () => {
  const researcher = derivePersona('answer questions from my uploaded documents about refunds')
  assert.strictEqual(researcher.role, 'researcher')
  assertCompletePersona(researcher, 'answer questions from my uploaded documents about refunds')

  const writer = derivePersona('draft a personal reply to every customer email')
  assert.strictEqual(writer.role, 'writer')
  assertCompletePersona(writer, 'draft a personal reply to every customer email')

  const greeter = derivePersona('make an agent that greets visitors')
  assert.strictEqual(greeter.name, 'Greet Visitor Agent')
  assert.ok(
    greeter.greeting.startsWith(`Hello! I'm ${greeter.name},`),
    `greeting must open with the name: ${JSON.stringify(greeter.greeting)}`,
  )
  assert.ok(greeter.greeting.includes('greet visitors'), 'greeting must use the user task words')
})

test('persona: no invented URLs, no key material survives', async () => {
  const prompt =
    'make a support agent, my key is sk-AbCdEfGhIjKlMnOpQrStUvWx0123456789AbCdEf and see https://secret.example.com/hook?token=abc123'
  const persona = derivePersona(prompt)
  assertCompletePersona(persona, prompt)
  const joined = [persona.name, persona.role, persona.greeting, persona.tone, persona.systemPrompt].join('\n')
  assert.ok(!joined.includes('sk-AbCdEfGhIjKlMnOpQrStUvWx'), 'key material must not appear in the persona')
  assert.ok(!joined.includes('secret.example.com'), 'a pasted URL must not appear in the persona')
  assert.ok(!/https?:\/\//.test(joined), 'no URL at all may appear in the persona')
  assert.ok(!persona.name.includes('sk-'), 'the name must never carry a key fragment')
})

test('persona: empty and one-word prompts still yield a usable persona', async () => {
  for (const prompt of ['', '   ', 'hi', 'agent']) {
    const persona = derivePersona(prompt)
    assertCompletePersona(persona, prompt)
    assert.strictEqual(persona.name, 'Helper Agent')
  }
})

test('templates: support-email has no api node and valid edges; both templates validate', async () => {
  const support = WORKFLOW_TEMPLATES.find((t) => t.id === 'support-email')
  assert.ok(support, 'support-email template must exist')
  assert.ok(!support.graph.nodes.some((n) => n.type === 'api'), 'support-email must ship no api node')
  assert.ok(
    !support.graph.nodes.some((n) => n.config && typeof n.config.url === 'string' && n.config.url.trim() === ''),
    'no template node may ship an empty url',
  )
  for (const template of WORKFLOW_TEMPLATES) {
    const ids = new Set(template.graph.nodes.map((n) => n.id))
    for (const edge of template.graph.edges) {
      assert.ok(ids.has(edge.source), `${template.id}: edge ${edge.id} source ${edge.source} is missing`)
      assert.ok(ids.has(edge.target), `${template.id}: edge ${edge.id} target ${edge.target} is missing`)
    }
    const error = validateGeneratedWorkflow(template.graph, template.description)
    assert.strictEqual(error, null, `${template.id} must pass validateGeneratedWorkflow: ${error}`)
  }
  // The support-email shape is the 16-node support workflow (Job 2):
  // trigger → greet → suggest → classify → 8 condition nodes → rag →
  // answer, with a clarify branch for route D, both feeding the output.
  // (Lane D's notes call it "15-node" — a miscount; the graph has 16
  // nodes and 23 edges, as asserted here.)
  assert.deepStrictEqual(
    support.graph.nodes.map((n) => n.type),
    ['trigger', 'llm', 'llm', 'llm', 'condition', 'condition', 'condition', 'condition', 'condition', 'condition', 'condition', 'condition', 'rag', 'llm', 'llm', 'output'],
  )
  assert.deepStrictEqual(
    support.graph.edges.map((e) => [e.source, e.target]),
    [
      ['t', 'greet'],
      ['greet', 'suggest'],
      ['suggest', 'classify'],
      ['classify', 'c1'],
      ['c1', 'rag'],
      ['c1', 'c2'],
      ['c2', 'rag'],
      ['c2', 'c3'],
      ['c3', 'rag'],
      ['c3', 'c4'],
      ['c4', 'rag'],
      ['c4', 'c5'],
      ['c5', 'rag'],
      ['c5', 'c6'],
      ['c6', 'rag'],
      ['c6', 'c7'],
      ['c7', 'rag'],
      ['c7', 'c8'],
      ['c8', 'rag'],
      ['c8', 'clarify'],
      ['rag', 'answer'],
      ['answer', 'out'],
      ['clarify', 'out'],
    ],
  )
})

async function postGenerate(prompt) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt } }),
  )
  return { res, body: await readJson(res) }
}

test('generate: AI path returns the designed persona alongside the workflow', async () => {
  llmFake.__setText(AI_WORKFLOW_COMPACT)
  llmFake.__setOk(true)
  const { res, body } = await postGenerate('make an agent that greets visitors')
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.ok(body.workflow, 'workflow must still be returned')
  assert.ok(body.fidelity, 'fidelity must still be returned')
  assertCompletePersona(body.persona, 'make an agent that greets visitors')
  assert.strictEqual(body.persona.name, 'Greet Visitor Agent')
  // The node systemPrompt stays the short task phrase — the persona is
  // the agent-level identity, not a rewrite of the node.
  const llmNode = body.workflow.nodes.find((n) => n.type === 'llm')
  assert.strictEqual(llmNode.config.systemPrompt, 'Greet visitors politely.')
})

test('generate: template fallback returns a persona from template + prompt', async () => {
  llmFake.__setOk(false)
  const { res, body } = await postGenerate('make an agent that greets visitors')
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.ok(body.workflow, 'workflow must still be returned')
  assert.ok(body.warning, 'fallback warning must still be returned')
  assertCompletePersona(body.persona, 'make an agent that greets visitors')
  // User words lead: the fallback persona is the greeter the user
  // asked for, not the faq template the scorer fell back to.
  assert.strictEqual(body.persona.name, 'Greet Visitor Agent')
  assert.strictEqual(body.persona.role, 'custom')
  llmFake.__setOk(true)
})

test('generate: mock path returns a persona too', async () => {
  process.env.NEXT_PUBLIC_MOCK_LLM = 'true'
  try {
    const { res, body } = await postGenerate('answer questions from my uploaded documents')
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assertCompletePersona(body.persona, 'answer questions from my uploaded documents')
    assert.strictEqual(body.persona.role, 'researcher')
  } finally {
    delete process.env.NEXT_PUBLIC_MOCK_LLM
  }
})
