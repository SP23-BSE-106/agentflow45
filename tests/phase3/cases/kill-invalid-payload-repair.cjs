/**
 * Kill the "invalid response payload" error (Job 10, Lane B — K3, K4,
 * K5, K6 + the generate wiring for K1/K2).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) — no
 * live server, no live provider.
 *
 * The fake LLM answers every call with one canned text, but the repair
 * pass and the compact retry need DIFFERENT replies per call, so these
 * cases rig a per-call script by temporarily replacing
 * `llmFake.chatCompletion` with a queue-driven wrapper (the compiled
 * handler calls it as `llm.chatCompletion(...)`, i.e. through the
 * module object, so the replacement is seen; the original is restored
 * in a `finally`). The wrapper records calls in the fake's own shape
 * so the same assertions read as in maker-generate.cjs. No shared
 * fake file is touched — the rig lives entirely in this case file.
 *
 * What is covered:
 * - (a) A rigged valid design JSON still parses and saves (source
 *   'ai'), and the call carries jsonMode + the 1024-token budget.
 * - (b) A fenced / prose-wrapped valid design parses (K2 lenient
 *   extraction) — no repair call is spent on a reply that IS JSON.
 * - (c) A rigged broken-but-repairable JSON is fixed by the ONE repair
 *   pass and the agent saves (K3); the repair prompt carries the
 *   broken JSON with a fix-only instruction, temperature 0, and the
 *   same key/budget as the main call — it is not a fresh design.
 * - (d) A rigged unparseable JSON whose repair also fails ends in the
 *   honest template fallback (K5): source 'template', warning
 *   'invalid response payload', no silent partial agent.
 * - (e) A rigged truncated reply arms the compact retry (K4): the
 *   retry prompt asks for a COMPACT design (fewer nodes), and the
 *   compact design then saves.
 * - (f) A reply with no JSON at all spends NO repair call (K3
 *   skips 'no-json'): exactly the two same-prompt attempts, then the
 *   honest fallback.
 * - (g) BYOK untouched (K6): with a caller key, the main call AND the
 *   repair call both carry that key and onlyAgentKey — no env-key
 *   substitution anywhere in the new wiring.
 * - (h) The extractor itself (stub on this branch; Lane A's K2 at
 *   merge): fenced, prose-wrapped, trailing-comma, truncated,
 *   no-json, invalid.
 * - (i) The token budget stays 1024 (K4 measurement — see lane notes).
 *
 * Require line for the coordinator to wire at merge (run.cjs):
 *   require('./cases/kill-invalid-payload-repair.cjs')
 * tsconfig wiring: none — the handler is already compiled via the
 * `src/app/api/agents/` glob, and `extractJson` is pulled in
 * through the handler's import.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const generate = require('@/app/api/agents/generate/handler')
const { GENERATE_MAX_TOKENS } = require('@/lib/workflow/generate')
const { extractJsonObject } = require('@/lib/workflow/extractJson')

const P1_PROMPT = 'I need an agent that answers customer questions from our refund policy'

// A valid maker design (same shape as maker-generate.cjs VALID_DESIGN):
// trigger → rag → llm → output, with the identity fields the design
// validator requires. P1 is a document question ("policy") but NOT a
// support prompt (no support word), so this workflow passes both the
// GAP-3 rag rule and fidelity with no retry.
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
const VALID_JSON = JSON.stringify(VALID_DESIGN)

// Broken but repairable: an unquoted key. The extractor finds a balanced
// candidate that will not parse ('invalid'), so the repair pass runs.
// The repair reply (VALID_JSON) is what the model returns when asked to
// fix only the syntax.
const BROKEN_JSON = VALID_JSON.replace('"name":', 'name:')

// Cut off mid-string: unclosed braces → the extractor says 'truncated'.
const TRUNCATED_JSON = '{"name": "Refund Policy Agent", "role": "resear'

async function postGenerate(prompt, extraBody) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

/**
 * Rig the fake LLM with a per-call script. Each entry is either the
 * reply text or a full { ok, text } result; exhausted scripts repeat
 * their last entry. Returns { calls, restore }: `calls` records every
 * call in the fake's shape; `restore` puts the original back.
 */
function rigScript(script) {
  const original = llmFake.chatCompletion
  const calls = []
  let i = 0
  llmFake.chatCompletion = async (options) => {
    const entry = script[Math.min(i, script.length - 1)]
    i += 1
    const effectiveKey =
      options.agentKeys && options.agentKeys.length > 0 ? options.agentKeys[0] : options.agentKey
    calls.push({ ...options, agentKey: effectiveKey })
    if (entry && typeof entry === 'object') return entry
    return { ok: true, text: entry, model: 'test-model', provider: 'test-provider' }
  }
  return { calls, restore: () => { llmFake.chatCompletion = original } }
}

function isRepairCall(call) {
  return typeof call.prompt === 'string' && call.prompt.includes('Fix ONLY the JSON syntax')
}

// ─── (a) Valid JSON still parses and saves ───────────────────────────────

test('kip (a): a valid design JSON parses and saves, jsonMode on, 1024-token budget', async () => {
  const { calls, restore } = rigScript([VALID_JSON])
  try {
    const { res, body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'ai', JSON.stringify(body))
    assert.strictEqual(body.persona && body.persona.name, 'Refund Policy Agent', JSON.stringify(body))
    assert.strictEqual(calls.length, 1, `expected one model call, got ${calls.length}: ${JSON.stringify(calls.map((c) => c.prompt))}`)
    assert.strictEqual(calls[0].jsonMode, true, 'the generate call must request JSON-mode (K1)')
    assert.strictEqual(calls[0].maxTokens, 1024, JSON.stringify(calls[0]))
    assert.strictEqual(calls[0].maxTokens, GENERATE_MAX_TOKENS, JSON.stringify(calls[0]))
  } finally {
    restore()
  }
})

// ─── (b) Fenced / prose-wrapped valid JSON parses, no repair ─────────────

test('kip (b): fenced and prose-wrapped valid JSON parses with no repair call', async () => {
  const wrapped = `Here is your agent design:\n\n\`\`\`json\n${VALID_JSON}\n\`\`\`\n\nLet me know if you want changes.`
  const { calls, restore } = rigScript([wrapped])
  try {
    const { body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(body.source, 'ai', JSON.stringify(body))
    assert.strictEqual(calls.length, 1, `a reply that IS JSON must not spend a repair call: ${calls.length}`)
    assert.ok(!calls.some(isRepairCall), 'no call may be a repair call here')
  } finally {
    restore()
  }
})

test('kip (b): a trailing comma in the design JSON still parses', async () => {
  const trailingComma = VALID_JSON.replace(/}$/, ',}')
  const { calls, restore } = rigScript([trailingComma])
  try {
    const { body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(body.source, 'ai', JSON.stringify(body))
    assert.strictEqual(calls.length, 1, `a trailing comma must not spend a repair call: ${calls.length}`)
  } finally {
    restore()
  }
})

// ─── (c) Broken-but-repairable JSON → repair pass fixes it ───────────────

test('kip (c): broken JSON is fixed by the one repair pass and the agent saves', async () => {
  const { calls, restore } = rigScript([BROKEN_JSON, VALID_JSON])
  try {
    const { res, body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'ai', JSON.stringify(body))
    assert.strictEqual(body.persona && body.persona.name, 'Refund Policy Agent', JSON.stringify(body))
    assert.strictEqual(calls.length, 2, `expected main + repair calls, got ${calls.length}`)
    // The repair is a fix, not a fresh design: it carries the broken
    // JSON with a fix-only instruction, temperature 0, the same
    // budget, and jsonMode — and never re-asks the user's prompt.
    const repair = calls[1]
    assert.ok(isRepairCall(repair), `second call is not the repair call: ${JSON.stringify(repair.prompt)}`)
    assert.ok(repair.prompt.includes(BROKEN_JSON), 'the repair prompt must carry the broken JSON')
    assert.ok(!repair.prompt.includes(P1_PROMPT), 'the repair must not re-ask the user prompt as a fresh design')
    assert.strictEqual(repair.temperature, 0, JSON.stringify(repair))
    assert.strictEqual(repair.maxTokens, GENERATE_MAX_TOKENS, JSON.stringify(repair))
    assert.strictEqual(repair.jsonMode, true, 'the repair call must also request JSON-mode (K1)')
    // The repair runs on the same chain (same key, same budget above)
    // but with its own small system text — a syntax fix, not the maker
    // skill: it must not re-ask for a fresh design.
    assert.ok(repair.system.includes('JSON repair'), `repair system text is not the repair instruction: ${JSON.stringify(repair.system)}`)
    assert.ok(!repair.system.includes('DOCUMENT RULE'), 'the repair must not carry the maker skill (that would be a fresh design)')
  } finally {
    restore()
  }
})

// ─── (d) Unparseable JSON, repair also fails → honest fallback ───────────

test('kip (d): unparseable JSON with a failed repair falls back honestly, no silent partial agent', async () => {
  // Both attempts get the same broken reply, and both repairs return it
  // broken again: main + repair, error retry, main + repair.
  const { calls, restore } = rigScript([BROKEN_JSON, BROKEN_JSON, BROKEN_JSON, BROKEN_JSON])
  try {
    const { body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assert.strictEqual(body._mock, true)
    assert.strictEqual(body.warning, 'invalid response payload', JSON.stringify(body))
    assert.strictEqual(calls.length, 4, `expected 2 attempts x (main + repair), got ${calls.length}`)
    assert.strictEqual(calls.filter(isRepairCall).length, 2, 'exactly one repair call per attempt')
    // The fallback warning is the honest reason — the "practice
    // version" banner wording on the create page is fed by this
    // reason, and it stays exactly as today (K5).
    assert.ok(!body.workflow || body.workflow.nodes.length > 0, 'the fallback still yields a template workflow')
  } finally {
    restore()
  }
})

// ─── (e) Truncated reply → compact retry ─────────────────────────────────

test('kip (e): a truncated reply arms the compact retry, which then saves', async () => {
  const { calls, restore } = rigScript([TRUNCATED_JSON, VALID_JSON])
  try {
    const { res, body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'ai', JSON.stringify(body))
    assert.strictEqual(calls.length, 2, `expected first attempt + compact retry, got ${calls.length}`)
    assert.strictEqual(calls[0].prompt, P1_PROMPT, 'the first attempt sends the prompt unchanged')
    assert.ok(
      calls[1].prompt.startsWith(P1_PROMPT) && /COMPACT/i.test(calls[1].prompt) && /at most 4 nodes/i.test(calls[1].prompt),
      `the retry must ask for a COMPACT design with fewer nodes: ${JSON.stringify(calls[1].prompt)}`,
    )
    assert.ok(!calls.some(isRepairCall), 'a truncated reply spends no repair call — it retries compact instead')
  } finally {
    restore()
  }
})

test('kip (e): a truncated reply that stays truncated falls back honestly after the compact retry', async () => {
  const { calls, restore } = rigScript([TRUNCATED_JSON, TRUNCATED_JSON])
  try {
    const { body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assert.strictEqual(body.warning, 'invalid response payload', JSON.stringify(body))
    assert.strictEqual(calls.length, 2, `expected first attempt + one compact retry, got ${calls.length}`)
    assert.ok(/COMPACT/i.test(calls[1].prompt), 'the retry must be the compact retry')
  } finally {
    restore()
  }
})

// ─── (f) No JSON at all → no repair call wasted ──────────────────────────

test('kip (f): a reply with no JSON spends no repair call', async () => {
  const { calls, restore } = rigScript(['Sorry, I cannot help with that.'])
  try {
    const { body } = await postGenerate(P1_PROMPT)
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assert.strictEqual(body.warning, 'invalid response payload', JSON.stringify(body))
    assert.strictEqual(calls.length, 2, `expected exactly the two same-prompt attempts, got ${calls.length}`)
    assert.ok(!calls.some(isRepairCall), 'no-json must never spend a repair call')
  } finally {
    restore()
  }
})

// ─── (g) BYOK untouched ───────────────────────────────────────────────────

test('kip (g): with a caller key, the main call and the repair call both lead with that key', async () => {
  // Contract updated 2026-12-16: the caller key is tried FIRST, then
  // the user's saved Settings keys — a dead page key must not shadow
  // working saved keys (every generate landed on the practice
  // version). Still no env-key substitution: onlyAgentKeys pins the
  // walk to the user's own keys.
  const callerKey = { provider: 'gemini', key: 'test-caller-key-123' }
  const { calls, restore } = rigScript([BROKEN_JSON, VALID_JSON])
  try {
    const { body } = await postGenerate(P1_PROMPT, { agentKey: callerKey })
    assert.strictEqual(body.source, 'ai', JSON.stringify(body))
    assert.strictEqual(calls.length, 2, `expected main + repair, got ${calls.length}`)
    for (const call of calls) {
      assert.deepStrictEqual(
        { provider: call.agentKey.provider, key: call.agentKey.key },
        callerKey,
        'each call must lead with the caller key',
      )
      assert.strictEqual(call.agentKey.source, 'caller', 'caller key is labelled as such')
      assert.strictEqual(call.onlyAgentKeys, true, 'user keys only — no env substitution (K6)')
      assert.strictEqual(call.onlyAgentKey, false, 'multi-key failover, not single-key pin')
    }
  } finally {
    restore()
  }
})

// ─── (h) Extractor units (stub on this branch; Lane A's K2 at merge) ─────

test('kip (h): extractor accepts fenced, prose-wrapped and trailing-comma JSON', async () => {
  assert.deepStrictEqual(extractJsonObject(`\`\`\`json\n${VALID_JSON}\n\`\`\``).value, VALID_DESIGN)
  const prose = `Here you go:\n${VALID_JSON}\nHope that helps.`
  assert.deepStrictEqual(extractJsonObject(prose).value, VALID_DESIGN)
  const trailing = VALID_JSON.replace(/}$/, ',}')
  assert.deepStrictEqual(extractJsonObject(trailing).value, VALID_DESIGN)
  const plainFence = `\`\`\`\n${VALID_JSON}\n\`\`\``
  assert.deepStrictEqual(extractJsonObject(plainFence).value, VALID_DESIGN)
})

test('kip (h): extractor classifies truncated, no-json and invalid distinctly', async () => {
  const truncated = extractJsonObject(TRUNCATED_JSON)
  assert.strictEqual(truncated.ok, false)
  assert.strictEqual(truncated.reason, 'truncated')
  assert.ok(truncated.raw.includes('"name": "Refund Policy Agent"'), 'truncated raw carries the cut-off JSON')

  const noJson = extractJsonObject('Sorry, I cannot help with that.')
  assert.strictEqual(noJson.ok, false)
  assert.strictEqual(noJson.reason, 'no-json')

  const invalid = extractJsonObject(BROKEN_JSON)
  assert.strictEqual(invalid.ok, false)
  assert.strictEqual(invalid.reason, 'invalid')
  assert.ok(invalid.raw.includes('name:'), 'invalid raw carries the broken candidate for the repair pass')
})

// ─── (i) Token budget stays 1024 (K4) ─────────────────────────────────────

test('kip (i): GENERATE_MAX_TOKENS stays 1024 — measured, not raised on a guess', async () => {
  assert.strictEqual(GENERATE_MAX_TOKENS, 1024, 'the K4 measurement keeps 1024; see lane notes')
})
