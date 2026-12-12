/**
 * Maker-design validation tests (Job 4, Lane C — M4/M5/M8, contract §6).
 *
 * Fixed behaviour under test:
 * - validateMakerDesign accepts a complete, usable design and returns it
 *   with assumptions defaulted to [] when missing.
 * - Every §6 gap case fails with a plain-words error naming the bad
 *   field: empty/generic/task-phrase/over-long name, bad role, empty
 *   greeting, empty tone, empty/over-long systemPrompt, non-array
 *   assumptions, and a workflow that does not expand.
 * - Role↔task (§6c, LIGHT rule): a support task with a clearly-wrong
 *   role (writer / analyst / critic) fails; arguable roles pass.
 * - Design↔workflow (§6e): a systemPrompt/greeting that promises
 *   answers from documents with no rag node fails; the reverse (rag
 *   present, no promise) is fine.
 * - NO support-shape check lives here: a condensed support design
 *   passes validateMakerDesign and is rejected downstream by
 *   validateGeneratedWorkflow (Gemini's 8-node support designs fail
 *   there and fall back to the template — the intended behaviour).
 * - repairDesignField recovers each field independently from the
 *   prompt via the derivePersona pieces; it never throws, even for an
 *   empty prompt.
 * - scrubDesign strips pasted keys/URLs from every text field —
 *   name, greeting, tone, systemPrompt, each assumptions[] entry, and
 *   every string value in workflow node configs — without mutating
 *   the input.
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const { validateMakerDesign, repairDesignField, scrubDesign } = require('@/lib/workflow/designValidation')
const { expandCompactWorkflow, validateGeneratedWorkflow } = require('@/lib/workflow/generate')
const { SYSTEM_PROMPT_MAX_LENGTH } = require('@/lib/agents/validation')
const { MAX_NAME_CHARS } = require('@/lib/inputLimits')

const SIMPLE_WORKFLOW = {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Answer the question.' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'l'], ['l', 'o']],
}

const RAG_WORKFLOW = {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'r', type: 'rag', config: { topK: 3 } },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Answer only from retrieved context.' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'r'], ['r', 'l'], ['l', 'o']],
}

function validDesign(overrides = {}) {
  return {
    name: 'Refund Policy Assistant',
    role: 'researcher',
    greeting: "Hello! I'm Refund Policy Assistant, here to help with refunds.",
    tone: 'friendly and polite',
    systemPrompt:
      'You are Refund Policy Assistant. Answer customer questions about refunds. If you do not know, say so plainly.',
    assumptions: ['Assumed the policy document is loaded in the knowledge base.'],
    workflow: RAG_WORKFLOW,
    ...overrides,
  }
}

/** Assert validation fails and at least one error names the field. */
function assertFailsWithField(raw, field) {
  const result = validateMakerDesign(raw)
  assert.strictEqual(result.ok, false, `design should fail validation: ${JSON.stringify(raw)}`)
  assert.ok(
    result.errors.some((error) => error.toLowerCase().includes(field.toLowerCase())),
    `an error should name "${field}": ${JSON.stringify(result.errors)}`,
  )
  return result.errors
}

test('design: a complete valid design passes, assumptions default to []', async () => {
  const result = validateMakerDesign(validDesign())
  assert.strictEqual(result.ok, true, JSON.stringify(result))
  assert.strictEqual(result.design.name, 'Refund Policy Assistant')
  assert.strictEqual(result.design.role, 'researcher')
  assert.deepStrictEqual(result.design.assumptions, [
    'Assumed the policy document is loaded in the knowledge base.',
  ])
  assert.deepStrictEqual(result.design.workflow, RAG_WORKFLOW)

  const noAssumptions = validDesign()
  delete noAssumptions.assumptions
  const defaulted = validateMakerDesign(noAssumptions)
  assert.strictEqual(defaulted.ok, true, JSON.stringify(defaulted))
  assert.deepStrictEqual(defaulted.design.assumptions, [])
})

test('design: a non-object is not a design', async () => {
  for (const raw of [null, undefined, 42, 'a design', ['name'], true]) {
    const result = validateMakerDesign(raw)
    assert.strictEqual(result.ok, false, `should fail for ${JSON.stringify(raw)}`)
    assert.ok(result.errors.length > 0, 'at least one error is reported')
  }
  assertFailsWithField({}, 'name')
})

test('design: empty name fails naming name', async () => {
  assertFailsWithField(validDesign({ name: '' }), 'name')
  assertFailsWithField(validDesign({ name: '   ' }), 'name')
  assertFailsWithField(validDesign({ name: 42 }), 'name')
  const missing = validDesign()
  delete missing.name
  assertFailsWithField(missing, 'name')
})

test('design: generic names fail naming name', async () => {
  for (const name of ['Agent', 'My Agent', 'New Agent', 'Helper Agent', 'AI Assistant', 'agent', 'NEW AGENT']) {
    assertFailsWithField(validDesign({ name }), 'name')
  }
})

test('design: a bare role word is not a name', async () => {
  for (const name of ['Writer', 'Researcher Agent', 'Fact Checker', 'Analyst', 'Custom Agent']) {
    assertFailsWithField(validDesign({ name }), 'name')
  }
})

test('design: a task phrase copied back as the name fails', async () => {
  assertFailsWithField(
    validDesign({ name: 'Answers Customer Questions From Our Refund Policy Agent' }),
    'name',
  )
  assertFailsWithField(validDesign({ name: 'Answer Questions About Refunds And Billing Policies' }), 'name')
  // Seven words with no function word is still a sentence, not a name.
  assertFailsWithField(validDesign({ name: 'Customer Billing Refund Pricing Subscription Support Helper' }), 'name')
  // Real names pass: task-shaped, 2–5 words, no function words.
  assert.strictEqual(validateMakerDesign(validDesign({ name: 'Customer Support Agent' })).ok, true)
  assert.strictEqual(validateMakerDesign(validDesign({ name: 'Refund Policy Assistant' })).ok, true)
})

test('design: name over the save cap fails naming name', async () => {
  assert.strictEqual(MAX_NAME_CHARS, 120, 'U3: MAX_NAME_CHARS is 120')
  assertFailsWithField(validDesign({ name: 'A'.repeat(121) }), 'name')
  assert.strictEqual(validateMakerDesign(validDesign({ name: 'A'.repeat(120) })).ok, true)
})

test('design: bad role fails naming role', async () => {
  for (const role of ['coder', 'admin', '', 'support', 'Researcher']) {
    assertFailsWithField(validDesign({ role }), 'role')
  }
  const missing = validDesign()
  delete missing.role
  assertFailsWithField(missing, 'role')
})

test('design: empty greeting and empty tone fail naming the field', async () => {
  assertFailsWithField(validDesign({ greeting: '' }), 'greeting')
  assertFailsWithField(validDesign({ greeting: '  ' }), 'greeting')
  assertFailsWithField(validDesign({ tone: '' }), 'tone')
  assertFailsWithField(validDesign({ tone: 7 }), 'tone')
  const missing = validDesign()
  delete missing.greeting
  assertFailsWithField(missing, 'greeting')
})

test('design: empty or over-long systemPrompt fails naming systemPrompt', async () => {
  assertFailsWithField(validDesign({ systemPrompt: '' }), 'systemPrompt')
  assertFailsWithField(validDesign({ systemPrompt: '   ' }), 'systemPrompt')
  assert.strictEqual(SYSTEM_PROMPT_MAX_LENGTH, 41000, 'save cap is 41,000')
  assertFailsWithField(validDesign({ systemPrompt: 'x'.repeat(41001) }), 'systemPrompt')
  assert.strictEqual(validateMakerDesign(validDesign({ systemPrompt: 'x'.repeat(41000) })).ok, true)
})

test('design: assumptions must be a list of strings', async () => {
  assertFailsWithField(validDesign({ assumptions: 'just one assumption' }), 'assumptions')
  assertFailsWithField(validDesign({ assumptions: ['fine', 42] }), 'assumptions')
  assert.strictEqual(validateMakerDesign(validDesign({ assumptions: [] })).ok, true)
})

test('design: a workflow that does not expand fails naming workflow', async () => {
  assertFailsWithField(validDesign({ workflow: undefined }), 'workflow')
  assertFailsWithField(validDesign({ workflow: { nodes: [], edges: [] } }), 'workflow')
  assertFailsWithField(
    validDesign({ workflow: { nodes: [{ id: 't', type: 'trigger' }], edges: [] } }),
    'workflow',
  )
  assertFailsWithField(
    validDesign({
      workflow: {
        nodes: [{ id: 't', type: 'trigger' }, { id: 'x', type: 'teleport' }],
        edges: [['t', 'x']],
      },
    }),
    'workflow',
  )
  assertFailsWithField(
    validDesign({
      workflow: {
        nodes: [{ id: 't', type: 'trigger' }],
        edges: [['t', 'missing']],
      },
    }),
    'workflow',
  )
})

test('design: document promise without a rag node fails; rag without a promise is fine', async () => {
  const promised = validDesign({
    systemPrompt:
      'You are Refund Policy Assistant. Answer customer questions from your documents. If you do not know, say so plainly.',
    workflow: SIMPLE_WORKFLOW,
  })
  const errors = assertFailsWithField(promised, 'systemPrompt')
  assert.ok(errors.some((error) => error.includes('rag')), `error should name the missing rag step: ${errors}`)

  const greetingPromised = validDesign({
    greeting: 'Hello! I answer from the knowledge base.',
    workflow: SIMPLE_WORKFLOW,
  })
  assertFailsWithField(greetingPromised, 'greeting')

  // The reverse is fine: a rag node with no document promise in the text.
  assert.strictEqual(validateMakerDesign(validDesign({ workflow: RAG_WORKFLOW })).ok, true)
  // And a promise WITH a rag node passes.
  assert.strictEqual(validateMakerDesign(validDesign({
    systemPrompt:
      'You are Refund Policy Assistant. Answer customer questions from your documents. If you do not know, say so plainly.',
    workflow: RAG_WORKFLOW,
  })).ok, true)
})

test('design: support task with a clearly-wrong role fails naming role', async () => {
  const supportText =
    'You are a customer support agent. Answer customer questions about billing and refunds politely.'
  for (const role of ['writer', 'analyst', 'critic']) {
    const errors = assertFailsWithField(
      validDesign({ role, systemPrompt: supportText, workflow: SIMPLE_WORKFLOW }),
      'role',
    )
    assert.ok(errors.some((error) => error.includes('support')), `error should name the support task: ${errors}`)
  }
  // Arguable roles are allowed by the LIGHT rule: reviewer classifies,
  // researcher answers from documents, custom is the catch-all.
  for (const role of ['reviewer', 'researcher', 'custom']) {
    const result = validateMakerDesign(validDesign({ role, systemPrompt: supportText, workflow: SIMPLE_WORKFLOW }))
    assert.strictEqual(result.ok, true, `role ${role} should be allowed for support: ${JSON.stringify(result)}`)
  }
  // And a non-support task with role writer is fine.
  assert.strictEqual(
    validateMakerDesign(
      validDesign({
        role: 'writer',
        systemPrompt: 'You are Draft Helper. Draft a reply to the customer email.',
        workflow: SIMPLE_WORKFLOW,
      }),
    ).ok,
    true,
  )
})

test('design: no support-shape check here — a condensed support design passes validation', async () => {
  // Gemini's condensed support shape (Lane A, 2/2 samples): the four
  // role markers, one condition, no clarify node. validateMakerDesign
  // must NOT reject it; validateGeneratedWorkflow owns the shape and
  // rejects it downstream, so the template fallback carries P8.
  const condensed = validDesign({
    name: 'Customer Support Agent',
    role: 'custom',
    systemPrompt:
      'You are Customer Support Agent. Greet customers, suggest questions, classify the request, answer from the knowledge base with citations, and ask for clarification when unsure.',
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'greet', type: 'llm', config: { role: 'greet', systemPrompt: 'Greet the user warmly.' } },
        { id: 'suggest', type: 'llm', config: { role: 'suggest', systemPrompt: 'Suggest questions.' } },
        {
          id: 'classify',
          type: 'llm',
          config: {
            role: 'classify',
            systemPrompt:
              'Classify the support request. Reply with exactly these three lines and nothing else: CATEGORY: <one of: billing, refunds> KB_NEEDED: yes|no QUERY: <search query>',
          },
        },
        {
          id: 'c1',
          type: 'condition',
          config: { condition: { field: 'state', operator: 'contains', value: 'CATEGORY: billing' } },
        },
        { id: 'rag', type: 'rag', config: { topK: 3 } },
        { id: 'answer', type: 'llm', config: { role: 'answer', systemPrompt: 'Answer from retrieved context.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [
        ['t', 'greet'],
        ['greet', 'suggest'],
        ['suggest', 'classify'],
        ['classify', 'c1'],
        ['c1', 'rag'],
        ['rag', 'answer'],
        ['answer', 'o'],
      ],
    },
  })
  const result = validateMakerDesign(condensed)
  assert.strictEqual(result.ok, true, JSON.stringify(result))
  const expanded = expandCompactWorkflow(condensed.workflow)
  assert.ok(!('error' in expanded), 'condensed workflow must expand')
  const supportPrompt = 'I need a customer support agent that answers questions from our knowledge base'
  const shapeError = validateGeneratedWorkflow(expanded.workflow, supportPrompt)
  assert.ok(
    typeof shapeError === 'string' && shapeError.length > 0,
    'the condensed shape must fail validateGeneratedWorkflow downstream (no clarify step)',
  )
})

test('repair: each field recovers independently from the prompt', async () => {
  const prompt = 'make an agent that greets visitors'
  assert.strictEqual(repairDesignField('name', prompt), 'Greet Visitor Agent')
  assert.strictEqual(repairDesignField('role', prompt), 'custom')
  const greeting = repairDesignField('greeting', prompt)
  assert.ok(greeting.length > 0, 'greeting must not be empty')
  assert.ok(greeting.includes('Greet Visitor Agent'), `greeting must name the agent: ${greeting}`)
  assert.strictEqual(repairDesignField('tone', prompt), 'friendly and polite')
  const systemPrompt = repairDesignField('systemPrompt', prompt)
  assert.ok(systemPrompt.includes('Greet Visitor Agent'), 'systemPrompt must carry the name')
  assert.ok(systemPrompt.includes(prompt), 'systemPrompt must carry the whole prompt')
  assert.ok(systemPrompt.length <= SYSTEM_PROMPT_MAX_LENGTH, 'systemPrompt must fit the cap')

  // A support prompt repairs to a support-shaped role, not a generic one.
  assert.strictEqual(
    repairDesignField('role', 'answer questions from my uploaded documents about refunds'),
    'researcher',
  )
  // An explicit name in the prompt wins for the name field.
  // ("River Helper" ends in "helper", so no " Agent" is appended —
  // the same rule derivePersona applies.)
  assert.strictEqual(
    repairDesignField('name', 'Build a River Helper agent that greets visitors'),
    'River Helper',
  )
})

test('repair: never throws, even for an empty prompt', async () => {
  for (const prompt of ['', '   ', 'hi']) {
    for (const field of ['name', 'role', 'greeting', 'tone', 'systemPrompt']) {
      const value = repairDesignField(field, prompt)
      assert.strictEqual(typeof value, 'string', `${field} must return a string`)
      assert.ok(value.length > 0, `${field} must not be empty for ${JSON.stringify(prompt)}`)
    }
  }
})

test('scrub: a pasted key and URL are removed from every field', async () => {
  // Synthetic key-like fixture (alphabet/digit runs, visibly fabricated —
  // never a real credential), built by concatenation so no secret-shaped
  // literal sits in source — the same convention as the test crypto
  // secret in tests/phase3/run.cjs.
  const key = 'sk-' + 'AbCdEfGhIjKlMnOpQrStUvWx0123456789AbCdEf'
  const url = 'https://secret.example.com/hook?token=abc123'
  const dirty = validDesign({
    name: `Refund Agent ${key}`,
    greeting: `Hello! See ${url} for details.`,
    tone: `friendly, see ${url}`,
    systemPrompt: `Answer questions. Key: ${key} Docs: ${url}`,
    assumptions: [`Assumed the key ${key} works`, `Docs at ${url}`],
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'l', type: 'llm', config: { systemPrompt: `Answer, see ${url}`, topK: 3, nested: { url } } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'l'], ['l', 'o']],
    },
  })
  const before = JSON.stringify(dirty)
  const clean = scrubDesign(dirty)
  // The input is never mutated.
  assert.strictEqual(JSON.stringify(dirty), before, 'scrubDesign must not mutate its input')
  const llmNode = clean.workflow.nodes.find((node) => node.id === 'l')
  // Only the TOP-LEVEL string config values are scrubbed (shallow
  // walk, per spec) — so the URL check covers the scrubbed fields
  // and the top-level config strings, not the nested object below.
  const scrubbedJoined = [
    clean.name,
    clean.greeting,
    clean.tone,
    clean.systemPrompt,
    ...clean.assumptions,
    llmNode.config.systemPrompt,
  ].join('\n')
  assert.ok(!scrubbedJoined.includes(key), 'key material must not survive the scrub')
  assert.ok(!scrubbedJoined.includes('secret.example.com'), 'a pasted URL must not survive the scrub')
  assert.ok(!/https?:\/\//.test(scrubbedJoined), 'no URL at all may survive the scrub')
  // Non-string config values are untouched (shallow walk only).
  assert.strictEqual(llmNode.config.topK, 3, 'numeric config values are untouched')
  assert.deepStrictEqual(llmNode.config.nested, { url }, 'nested config objects are left untouched')
  // Edges and structure survive the scrub.
  assert.deepStrictEqual(clean.workflow.edges, [['t', 'l'], ['l', 'o']])
  assert.strictEqual(clean.role, 'researcher', 'role is not a text field and is untouched')
})

test('scrub: an invented URL in systemPrompt is scrubbed, not kept', async () => {
  const design = validDesign({
    systemPrompt: 'You are Refund Policy Assistant. Send updates via https://api.example.com/send-email.',
  })
  const clean = scrubDesign(design)
  assert.ok(!clean.systemPrompt.includes('api.example.com'), 'invented URL must be scrubbed')
  assert.ok(!/https?:\/\//.test(clean.systemPrompt), 'no URL may remain in systemPrompt')
  assert.ok(clean.systemPrompt.includes('Refund Policy Assistant'), 'the rest of the text survives')
})

test('scrub (Lane G): config.url survives, a key-like token in systemPrompt does not', async () => {
  // The `url` key is skipped by the scrub: config.url is a legitimate
  // workflow URL, judged by stripPlaceholderApiUrls + the N4 prune —
  // scrubbing it would destroy a user-supplied URL before prune sees it.
  // Synthetic key-like fixture, concatenated like the scrub test above
  // so no secret-shaped literal sits in source.
  const key = 'sk-' + 'AbCdEfGhIjKlMnOpQrStUvWx0123456789AbCdEf'
  const design = validDesign({
    systemPrompt: `You are Refund Policy Assistant. Key: ${key}`,
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'a', type: 'api', config: { url: 'https://hooks.acme-corp.com/notify' } },
        { id: 'l', type: 'llm', config: { systemPrompt: 'See https://secret.example.com/hook for details.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'a'], ['a', 'l'], ['l', 'o']],
    },
  })
  const clean = scrubDesign(design)
  const apiNode = clean.workflow.nodes.find((node) => node.id === 'a')
  assert.strictEqual(apiNode.config.url, 'https://hooks.acme-corp.com/notify', 'config.url must survive the scrub')
  const llmNode = clean.workflow.nodes.find((node) => node.id === 'l')
  assert.ok(!llmNode.config.systemPrompt.includes('secret.example.com'), 'other config strings are still scrubbed')
  assert.ok(!clean.systemPrompt.includes(key), 'key material in systemPrompt must not survive')
  assert.ok(!/https?:\/\//.test(clean.systemPrompt), 'no URL may remain in systemPrompt')
})
