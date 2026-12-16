/**
 * Agent-maker skill generate tests (Job 4, Lane B — M2, M3, M4, M7, I3).
 *
 * Fixed behaviour under test:
 * - The generate call sends the maker skill PLUS the full
 *   GENERATE_SYSTEM_PROMPT as its system text
 *   (GENERATE_MAKER_SYSTEM_PROMPT), at GENERATE_MAX_TOKENS = 1024 —
 *   the Lane B decision, measured on Gemini (skill+full beats
 *   skill-alone on the support prompt, equal on the one-liner).
 *   Neither text names a provider or a model.
 * - The model must return ONE strict design object; a failed design
 *   validation counts as an attempt error (one same-prompt error
 *   retry, then the honest template fallback with the reason named).
 * - A validated design's persona is the design's own, with per-field
 *   repair (repairDesignField, else derivePersona for that field)
 *   for a bad/missing identity field — never a whole-design discard.
 * - The response carries `assumptions[]` (scrubbed, at most 10
 *   entries, each at most 200 chars) when the design has them, and no
 *   assumptions field otherwise. The mock path carries none, ever.
 *
 * STUB NOTE (Lane B): `designValidation.ts` is still the coordinator
 * stub — validateMakerDesign and repairDesignField THROW. So a valid
 * design can never travel end-to-end through the handler in this
 * lane: every AI-path case below lands on the template fallback, and
 * the valid-design end-to-end is NOT_TESTED here (Lane E proves the
 * integrated path against Lane C's real module). The cases are written
 * to pass against BOTH the stub and the real module: the repair cases
 * call designPersona directly and branch on whether repairDesignField
 * throws, and the handler cases assert on the stub-visible behaviour
 * (system text, token budget, retry count, fallback warning) that the
 * real module preserves.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const dbFake = require('../fakes/db.cjs')
const llmFake = require('../fakes/llm.cjs')
const { encrypt } = require('@/lib/crypto')

const generate = require('@/app/api/agents/generate/handler')
const { MAKER_SKILL_PROMPT } = require('@/lib/workflow/makerSkill')
const {
  GENERATE_SYSTEM_PROMPT,
  GENERATE_MAKER_SYSTEM_PROMPT,
  GENERATE_MAX_TOKENS,
  designPersona,
  capAssumptions,
  buildRetryPrompt,
} = require('@/lib/workflow/generate')
const { repairDesignField } = require('@/lib/workflow/designValidation')
const { derivePersona } = require('@/lib/workflow/persona')
const { AGENT_ROLES } = require('@/lib/agents/validation')

const P1_PROMPT = 'I need an agent that answers customer questions from our refund policy'

// The OLD output shape: a bare workflow with no design fields. Under
// the maker skill this is an invalid design (no name/role/greeting/
// tone/systemPrompt/assumptions), so it must error, retry once with
// the same prompt, then fall back honestly.
const WORKFLOW_ONLY_JSON = JSON.stringify({
  workflow: {
    nodes: [
      { id: 't', type: 'trigger' },
      { id: 'r', type: 'rag', config: { topK: 3 } },
      { id: 'l', type: 'llm', config: { systemPrompt: 'Answer only from retrieved context.' } },
      { id: 'o', type: 'output' },
    ],
    edges: [['t', 'r'], ['r', 'l'], ['l', 'o']],
  },
})

const VALID_DESIGN = {
  name: 'Refund Policy Agent',
  role: 'researcher',
  greeting: 'Hello! I am the Refund Policy Agent. How can I help with our refund policy today?',
  tone: 'friendly and polite',
  systemPrompt: 'You are the Refund Policy Agent. Answer only from the refund policy document. Never claim to be a general AI assistant.',
  assumptions: ['Assumed the refund policy document is loaded in the knowledge base.'],
  workflow: {
    nodes: [
      { id: 't', type: 'trigger' },
      { id: 'r', type: 'rag', config: { topK: 3 } },
      { id: 'l', type: 'llm', config: { systemPrompt: 'Answer only from retrieved context.' } },
      { id: 'o', type: 'output' },
    ],
    edges: [['t', 'r'], ['r', 'l'], ['l', 'o']],
  },
}

async function postGenerate(prompt, extraBody) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

/** True while designValidation is still the coordinator stub (repairDesignField throws). */
function repairThrows() {
  try {
    repairDesignField('greeting', 'test prompt')
    return false
  } catch {
    return true
  }
}

// ─── M2: the skill is what the call asks for ───────────────────────────────

test('maker: generate sends the skill + full prompt at the 1024-token budget', async () => {
  llmFake.__setText(WORKFLOW_ONLY_JSON)
  const { res, body } = await postGenerate(P1_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  const call = llmFake.__calls()[0]
  assert.strictEqual(call.system, GENERATE_MAKER_SYSTEM_PROMPT, 'system text is not the maker prompt')
  assert.strictEqual(call.maxTokens, 1024, JSON.stringify(call))
  assert.strictEqual(call.maxTokens, GENERATE_MAX_TOKENS, JSON.stringify(call))
  assert.ok(call.system.includes('DOCUMENT RULE'), 'system prompt lacks the rag requirement')
  assert.ok(call.system.includes('SUPPORT RULE'), 'system prompt lacks the support shape')
  assert.ok(call.system.includes('assumptions'), 'system prompt never asks for assumptions')
})

test('maker: stored provider keys are passed in preset order without env-key substitution', async () => {
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider: 'huggingface',
    encryptedKey: encrypt('hf-test-key-9101'),
    model: 'moonshotai/Kimi-K3',
  })
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider: 'openrouter',
    encryptedKey: encrypt('sk-test-openrouter-1234'),
    model: 'openai/gpt-4o',
  })
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider: 'grok',
    encryptedKey: encrypt('xai-test-grok-5678'),
    model: 'grok-4.7',
  })
  const { res } = await postGenerate(P1_PROMPT)
  assert.strictEqual(res.status, 200)
  const call = llmFake.__calls()[0]
  assert.deepStrictEqual(
    call.agentKeys.map((key) => key.provider),
    ['openrouter', 'huggingface', 'grok'],
    'all saved keys should be tried in provider preset order',
  )
  assert.strictEqual(call.onlyAgentKeys, true, 'the saved-key chain must not silently switch to server env keys')
  assert.strictEqual(call.onlyAgentKey, false, 'saved keys must use the multi-key failover path')
})

test('maker: a page-typed key is tried first, then saved Settings keys — never shadowing them', async () => {
  // Regression (2026-12-16): a dead/wrong-provider key typed on the
  // create page used to be the ONLY key tried, so every generate fell
  // back to the practice version while working saved keys sat unused.
  await dbFake.__db.collection('api_keys').insertOne({
    userId: jwtFake.USER_A_ID,
    provider: 'google',
    encryptedKey: encrypt('google-saved-key-1234'),
    model: 'gemini-3.5-flash-lite',
  })
  llmFake.__setText(JSON.stringify(VALID_DESIGN))
  const { res, body } = await postGenerate(P1_PROMPT, {
    agentKey: { provider: 'openrouter', key: 'sk-or-page-typed-key' },
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  const call = llmFake.__calls()[0]
  assert.deepStrictEqual(
    call.agentKeys.map((key) => `${key.provider}:${key.source}`),
    ['openrouter:caller', 'google:stored'],
    'page key first, then saved keys, each labelled with its source',
  )
  assert.strictEqual(call.onlyAgentKeys, true, 'user keys only — no silent env substitution')
  assert.strictEqual(call.onlyAgentKey, false, 'multi-key failover path, not single-key')
})

test('maker: neither the skill nor the appended prompt names a provider or model', async () => {
  for (const text of [MAKER_SKILL_PROMPT, GENERATE_SYSTEM_PROMPT, GENERATE_MAKER_SYSTEM_PROMPT]) {
    for (const banned of ['Gemini', 'gemini-', 'NVIDIA', 'Nvidia', 'OpenAI', 'Anthropic', 'Claude', 'Kimi', 'kimi-', 'gpt-4', 'gpt-3', 'Moonshot', 'Groq', 'Cohere']) {
      assert.ok(!text.includes(banned), `system text names a provider/model: "${banned}"`)
    }
  }
  assert.ok(
    GENERATE_MAKER_SYSTEM_PROMPT.includes(MAKER_SKILL_PROMPT),
    'combined prompt does not contain the skill verbatim',
  )
  assert.ok(
    GENERATE_MAKER_SYSTEM_PROMPT.includes(GENERATE_SYSTEM_PROMPT),
    'combined prompt does not contain the full generate prompt verbatim',
  )
})

// ─── M3: invalid design → error retry → honest template fallback ──────────

test('maker: workflow-only JSON is an invalid design — retry, then template fallback naming it', async () => {
  llmFake.__setText(WORKFLOW_ONLY_JSON)
  const { body } = await postGenerate(P1_PROMPT)
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.strictEqual(body._mock, true)
  // The design-validation failure is an error: exactly one same-prompt
  // retry (2 model calls), not a fidelity retry with named steps.
  assert.strictEqual(llmFake.__calls().length, 2, JSON.stringify(llmFake.__calls().map((c) => c.prompt)))
  assert.strictEqual(llmFake.__calls()[0].prompt, P1_PROMPT)
  assert.strictEqual(llmFake.__calls()[1].prompt, P1_PROMPT)
  assert.ok(!llmFake.__calls()[1].prompt.includes('missing these requested steps'), JSON.stringify(llmFake.__calls()[1]))
  assert.ok(/invalid agent design/i.test(String(body.warning)), JSON.stringify(body))
  assert.ok(body.persona && typeof body.persona.name === 'string' && body.persona.name.length > 0, JSON.stringify(body))
})

test('maker: malformed JSON still falls back as invalid response payload, after one retry', async () => {
  llmFake.__setText('{"name": "Refund Policy Agent", "role": "resear')
  const { body } = await postGenerate(P1_PROMPT)
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.strictEqual(llmFake.__calls().length, 2, JSON.stringify(llmFake.__calls().map((c) => c.prompt)))
  assert.strictEqual(body.warning, 'invalid response payload')
})

// ─── M4: per-field repair (direct — the stub blocks the handler path) ─────

test('maker: a valid design keeps its own persona untouched, no fields repaired', async () => {
  const { persona, repairedFields } = designPersona(VALID_DESIGN, P1_PROMPT)
  assert.deepStrictEqual(repairedFields, [])
  assert.strictEqual(persona.name, VALID_DESIGN.name)
  assert.strictEqual(persona.role, VALID_DESIGN.role)
  assert.strictEqual(persona.greeting, VALID_DESIGN.greeting)
  assert.strictEqual(persona.tone, VALID_DESIGN.tone)
  assert.strictEqual(persona.systemPrompt, VALID_DESIGN.systemPrompt)
})

test('maker: an empty greeting is repaired for that field only, never the whole design', async () => {
  const design = { ...VALID_DESIGN, greeting: '' }
  const { persona, repairedFields } = designPersona(design, P1_PROMPT)
  assert.deepStrictEqual(repairedFields, ['greeting'])
  assert.ok(typeof persona.greeting === 'string' && persona.greeting.length > 0, JSON.stringify(persona))
  // The other fields still come from the design, not the fallback.
  assert.strictEqual(persona.name, VALID_DESIGN.name)
  assert.strictEqual(persona.role, VALID_DESIGN.role)
  assert.strictEqual(persona.systemPrompt, VALID_DESIGN.systemPrompt)
  // With the stub, repairDesignField throws, so the fallback for that
  // field is derivePersona's value exactly; with Lane C's real module
  // the repaired value is its own deterministic fallback.
  if (repairThrows()) {
    assert.strictEqual(persona.greeting, derivePersona(P1_PROMPT).greeting)
  }
})

test('maker: a role outside AGENT_ROLES is repaired to a valid role', async () => {
  const design = { ...VALID_DESIGN, role: 'wizard' }
  const { persona, repairedFields } = designPersona(design, P1_PROMPT)
  assert.deepStrictEqual(repairedFields, ['role'])
  assert.ok((AGENT_ROLES).includes(persona.role), JSON.stringify(persona))
  if (repairThrows()) {
    assert.strictEqual(persona.role, derivePersona(P1_PROMPT).role)
  }
})

test('maker: several bad fields are each repaired independently', async () => {
  const design = { ...VALID_DESIGN, name: '   ', tone: '', systemPrompt: '' }
  const { persona, repairedFields } = designPersona(design, P1_PROMPT)
  assert.deepStrictEqual([...repairedFields].sort(), ['name', 'systemPrompt', 'tone'])
  for (const field of ['name', 'tone', 'systemPrompt']) {
    assert.ok(typeof persona[field] === 'string' && persona[field].length > 0, `${field} still empty: ${JSON.stringify(persona)}`)
  }
  assert.strictEqual(persona.role, VALID_DESIGN.role)
  assert.strictEqual(persona.greeting, VALID_DESIGN.greeting)
  if (repairThrows()) {
    const fallback = derivePersona(P1_PROMPT)
    assert.strictEqual(persona.name, fallback.name)
    assert.strictEqual(persona.tone, fallback.tone)
    assert.strictEqual(persona.systemPrompt, fallback.systemPrompt)
  }
})

test('maker: the fidelity retry prompt names repaired design fields as well as missing steps', async () => {
  const retry = buildRetryPrompt(P1_PROMPT, ['condition'], ['greeting', 'tone'])
  assert.ok(retry.includes('missing these requested steps: condition'), retry)
  assert.ok(retry.includes('greeting'), retry)
  assert.ok(retry.includes('tone'), retry)
  assert.ok(retry.includes('missing or invalid in these fields: greeting, tone'), retry)
  const plain = buildRetryPrompt(P1_PROMPT, ['condition'])
  assert.ok(!plain.includes('missing or invalid in these fields'), plain)
})

// ─── I3: assumptions passthrough ───────────────────────────────────────────

test('maker: assumptions are scrubbed and capped — 10 max, 200 chars each, no secrets', async () => {
  assert.strictEqual(capAssumptions(undefined), undefined)
  assert.strictEqual(capAssumptions([]), undefined)
  assert.strictEqual(capAssumptions(['', '   ']), undefined)
  assert.strictEqual(capAssumptions('not an array'), undefined)
  assert.deepStrictEqual(capAssumptions(['Assumed this is a support agent.', 42, null]), ['Assumed this is a support agent.'])
  const twelve = Array.from({ length: 12 }, (_, i) => `Assumption ${i + 1}`)
  const capped = capAssumptions(twelve)
  assert.strictEqual(capped.length, 10, JSON.stringify(capped))
  assert.deepStrictEqual(capped, twelve.slice(0, 10))
  const long = `x`.repeat(250)
  const truncated = capAssumptions([long])
  assert.strictEqual(truncated.length, 1)
  assert.strictEqual(truncated[0].length, 200)
  assert.strictEqual(truncated[0], 'x'.repeat(200))
  const withSecrets = capAssumptions([
    'Assumed the doc at https://internal.example.com/policy.pdf is loaded.',
    'Assumed key abcDEF1234567890abcdef1234567890 is used for lookup.',
  ])
  assert.strictEqual(withSecrets.length, 2, JSON.stringify(withSecrets))
  assert.ok(!withSecrets[0].includes('https://'), JSON.stringify(withSecrets))
  assert.ok(!withSecrets[1].includes('abcDEF1234567890abcdef1234567890'), JSON.stringify(withSecrets))
})

test('maker: absent assumptions mean no assumptions field in the response', async () => {
  // With the stub every AI attempt fails design validation, so the
  // response is the template fallback — which must never fabricate
  // assumptions. (The present→returned path is NOT_TESTED in this lane;
  // Lane E proves it against Lane C's real module.)
  llmFake.__setText(WORKFLOW_ONLY_JSON)
  const { body } = await postGenerate(P1_PROMPT)
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.strictEqual('assumptions' in body, false, JSON.stringify(body))
})

test('maker: the mock path carries no assumptions, ever', async () => {
  process.env.MOCK_LLM = 'true'
  try {
    const { body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assert.strictEqual(body._mock, true)
    assert.strictEqual('assumptions' in body, false, JSON.stringify(body))
  } finally {
    delete process.env.MOCK_LLM
  }
})

// ─── Lane E (P8): explicit name in the prompt wins ───────────────────────
// Live proof P8 found the LLM composing a near-miss name from the prompt
// body ("AgentFlow Customer Support Agent", 0/3 samples exact) instead of
// the title-line name ("AI Customer Support Agent"). designPersona now
// prefers the prompt's explicit name — the save path's precedence
// (user-typed > explicit-in-prompt > derived) applied to the AI path.
const NAMING_TITLE_PROMPT =
  '# AI Customer Support Agent – Workflow Instructions\n\nBuild a fully functional AI Customer Support Agent for AgentFlow.'

test('maker (Lane E): an explicit name in the prompt wins over the design name', async () => {
  const { persona, repairedFields } = designPersona(VALID_DESIGN, NAMING_TITLE_PROMPT)
  assert.strictEqual(persona.name, 'AI Customer Support Agent', JSON.stringify(persona))
  // The design's greeting named the design's name — the name inside it
  // is swapped too, so the agent never introduces itself by another name.
  assert.strictEqual(
    persona.greeting,
    'Hello! I am the AI Customer Support Agent. How can I help with our refund policy today?',
    JSON.stringify(persona),
  )
  assert.ok(!persona.greeting.includes('Refund Policy Agent'), JSON.stringify(persona))
  // Everything else still comes from the design, not the fallback.
  assert.strictEqual(persona.role, VALID_DESIGN.role)
  assert.strictEqual(persona.tone, VALID_DESIGN.tone)
  assert.strictEqual(persona.systemPrompt, VALID_DESIGN.systemPrompt)
  assert.deepStrictEqual(repairedFields, [])
})

test('maker (Lane E): explicit name wins even when the greeting never named the design', async () => {
  const design = { ...VALID_DESIGN, greeting: 'Hello! How can I help you today?' }
  const { persona } = designPersona(design, NAMING_TITLE_PROMPT)
  assert.strictEqual(persona.name, 'AI Customer Support Agent', JSON.stringify(persona))
  assert.strictEqual(persona.greeting, 'Hello! How can I help you today?', JSON.stringify(persona))
})

test('maker (Lane E): the ASK-AGENT RULE requires a node, not words in an llm step', async () => {
  assert.ok(
    GENERATE_MAKER_SYSTEM_PROMPT.includes('MUST be an executeWorkflow node'),
    'skill never says the consultation must be a node',
  )
  assert.ok(
    GENERATE_MAKER_SYSTEM_PROMPT.includes('does not replace the rag node'),
    'skill never says the ask step does not replace rag',
  )
})
