/**
 * Agent-naming invented-URL guard tests (N4, Lane C) + generate/template
 * legs of N2.
 *
 * Fixed behaviour under test:
 * - N4 — an api/httpRequest node keeps its URL ONLY when the user
 *   supplied it: named in the prompt (`extractUrlsFromText`), or
 *   passed explicitly via `pruneWorkflow`'s `userSuppliedUrls`
 *   (credential / user-typed canvas config). A URL the model produced
 *   that appears nowhere in the prompt is invented and its node is
 *   DROPPED, edges re-wired, with a plain-words warning naming the
 *   step — even when the host looks real. This closes the R6 hole:
 *   the model invented `https://api.agentflow.com/v1/support` for
 *   Zohaib's agent, a host that does not exist, and the old
 *   placeholder filter let it through because the host is plausible.
 *   The placeholder strip (`isPlaceholderApiUrl` /
 *   `stripPlaceholderApiUrls`) stays as the second line of defence:
 *   a placeholder URL is dropped as a placeholder even when the user
 *   named it in the prompt. The generate path's node config comes
 *   from the model, so it is never treated as user-supplied there.
 * - N2 — `/api/agents/generate` returns a whole persona (name, role,
 *   greeting, tone, systemPrompt — nothing blank, never "Untitled")
 *   on ALL THREE paths: AI, template fallback, mock. The support-email
 *   template api node stays dropped (A5, not resurrected).
 * - SEC1 — a pasted key or URL never lands in a name, greeting, or
 *   systemPrompt (existing `stripSecretsFromText` scrubbing, reused).
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const generate = require('@/app/api/agents/generate/handler')
const {
  extractUrlsFromText,
  normalizeApiUrl,
  validateGeneratedWorkflow,
} = require('@/lib/workflow/generate')
const { pruneWorkflow, pruneWarningText } = require('@/lib/workflow/pruneWorkflow')
const { AGENT_ROLES } = require('@/lib/agents/validation')
const { WORKFLOW_TEMPLATES } = require('@/lib/workflow/templates')

// ─── Graph helpers ────────────────────────────────────────────────────

function graph(nodes, edges) {
  return {
    name: 'G',
    description: '',
    nodes: nodes.map(([id, type, config]) => ({
      id,
      name: type.charAt(0).toUpperCase() + type.slice(1),
      type,
      description: '',
      config: config ?? {},
    })),
    edges: edges.map(([source, target], i) => ({ id: `e${i + 1}`, source, target })),
  }
}

function nodeTypes(workflow) {
  return workflow.nodes.map((n) => n.type)
}

function edgePairs(workflow) {
  return workflow.edges.map((e) => [e.source, e.target])
}

/** Every node appears in at least one edge and a trigger reaches an output. */
function assertConnected(workflow, label) {
  const ids = new Set(workflow.nodes.map((n) => n.id))
  assert.ok(ids.size > 0, `${label}: workflow has no nodes`)
  for (const node of workflow.nodes) {
    const degree = workflow.edges.filter((e) => e.source === node.id || e.target === node.id).length
    assert.ok(degree >= 1, `${label}: node ${node.id} (${node.type}) is in no edge`)
  }
  const outgoing = new Map()
  for (const edge of workflow.edges) {
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target])
  }
  const triggers = workflow.nodes.filter((n) => n.type === 'trigger').map((n) => n.id)
  const outputs = new Set(workflow.nodes.filter((n) => n.type === 'output').map((n) => n.id))
  const reachable = new Set()
  const queue = [...triggers]
  while (queue.length > 0) {
    const id = queue.shift()
    if (reachable.has(id)) continue
    reachable.add(id)
    queue.push(...(outgoing.get(id) ?? []))
  }
  assert.ok([...reachable].some((id) => outputs.has(id)), `${label}: no trigger reaches an output`)
  assert.strictEqual(
    validateGeneratedWorkflow(workflow, 'Greet the user warmly.'),
    null,
    `${label}: pruned workflow must pass validateGeneratedWorkflow`,
  )
}

/** A generated agent comes out whole: identity, prompts, name, persona. */
function assertWholePersona(persona, label) {
  assert.ok(persona && typeof persona === 'object', `${label}: persona missing: ${JSON.stringify(persona)}`)
  for (const field of ['name', 'role', 'greeting', 'tone', 'systemPrompt']) {
    assert.strictEqual(typeof persona[field], 'string', `${label}: persona.${field} must be a string`)
    assert.ok(persona[field].trim().length > 0, `${label}: persona.${field} is blank`)
  }
  assert.ok(
    (AGENT_ROLES).includes(persona.role),
    `${label}: persona.role "${persona.role}" is not a known role`,
  )
  assert.ok(!persona.name.includes('Untitled'), `${label}: persona.name must never be Untitled: ${persona.name}`)
  assert.ok(
    persona.greeting.includes(persona.name),
    `${label}: greeting must name the agent: ${persona.greeting}`,
  )
}

const INVENTED_URL = 'https://api.agentflow.com/v1/support'
const USER_URL = 'https://hooks.acme-corp.com/notify'
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast'

const SUPPORT_PROMPT = 'Build an AI Customer Support Agent that classifies support requests and sends them to the support API.'

// Job 4 (M3): the AI path now expects a full design — every LLM fixture
// below wraps its workflow in this design. Its systemPrompt deliberately
// names no URL (the N4/SEC1 tests assert the persona stays URL-free),
// and it carries no document-promise phrase (the workflows have no rag).
const SUPPORT_DESIGN = {
  name: 'Support Ticket Agent',
  role: 'custom',
  greeting: "Hello! I'm Support Ticket Agent, ready to sort your requests.",
  tone: 'professional and direct',
  systemPrompt:
    'You are Support Ticket Agent, a custom agent. Classify support requests and send them to the support API.',
  assumptions: [],
}
/** Wrap a compact workflow in a design object, as the model now returns. */
function asDesign(design, workflow) {
  return JSON.stringify({ ...design, workflow })
}

// ─── extractUrlsFromText / normalizeApiUrl ────────────────────────────

test('urls: extractUrlsFromText finds prompt URLs, dedupes, strips trailing punctuation', async () => {
  assert.deepStrictEqual(
    extractUrlsFromText(`Send it to ${USER_URL} and also ${USER_URL}.`),
    ['hooks.acme-corp.com/notify'],
    'the same URL twice must come back once, normalised',
  )
  assert.deepStrictEqual(
    extractUrlsFromText(`Fetch the weather from ${WEATHER_URL}. Summarise it.`),
    ['api.open-meteo.com/v1/forecast'],
    'a URL at the end of a sentence keeps its host + path, not the full stop',
  )
  assert.deepStrictEqual(extractUrlsFromText('make an agent that greets visitors'), [])
  assert.deepStrictEqual(
    extractUrlsFromText('Call HTTPS://Hooks.Acme-Corp.COM/Notify for updates.'),
    ['hooks.acme-corp.com/notify'],
    'matching is case-insensitive on scheme and host',
  )
  assert.strictEqual(normalizeApiUrl('https://hooks.acme-corp.com/notify/'), 'hooks.acme-corp.com/notify')
  assert.strictEqual(normalizeApiUrl(''), null)
  assert.strictEqual(normalizeApiUrl(undefined), null)
})

// ─── pruneWorkflow: N4 ────────────────────────────────────────────────

test('prune N4: the invented api.agentflow.com URL is dropped, step named, workflow rewired', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Classify the support request.' }],
        ['a', 'api', { url: INVENTED_URL }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'a'], ['a', 'o']],
    ),
    { prompt: SUPPORT_PROMPT, role: 'custom', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.type === 'api'), 'invented api node must be dropped')
  assert.ok(
    !JSON.stringify(workflow).includes('api.agentflow.com'),
    'the invented URL must survive nowhere in the workflow',
  )
  assert.deepStrictEqual(nodeTypes(workflow), ['trigger', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(workflow), [['t', 'l'], ['l', 'o']])
  assert.strictEqual(pruned.length, 1, JSON.stringify(pruned))
  assert.strictEqual(pruned[0].type, 'api')
  assert.ok(pruned[0].reason.includes('no web address was supplied'), JSON.stringify(pruned))
  assert.ok(pruned[0].reason.includes(INVENTED_URL), JSON.stringify(pruned))
  const warning = pruneWarningText(pruned, false)
  assert.ok(warning.includes('"Api" (api)'), `warning must name the dropped step: ${warning}`)
  assert.ok(warning.includes('no web address was supplied'), warning)
  assertConnected(workflow, 'invented api')
})

test('prune N4: a user-supplied URL in the prompt is kept', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Summarise the weather.' }],
        ['h', 'httpRequest', { url: WEATHER_URL, method: 'GET' }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'h'], ['h', 'o']],
    ),
    { prompt: `Fetch the weather from ${WEATHER_URL} and summarise it.`, role: 'custom', documentIds: [] },
  )
  assert.ok(workflow.nodes.some((n) => n.type === 'httpRequest'), 'user-supplied URL must be kept')
  assert.strictEqual(
    workflow.nodes.find((n) => n.type === 'httpRequest').config.url,
    WEATHER_URL,
    'the kept URL must be the one the user supplied, unchanged',
  )
  assert.deepStrictEqual(pruned, [], JSON.stringify(pruned))
  assertConnected(workflow, 'user-supplied URL')
})

test('prune N4: a user-supplied URL ending a sentence in the prompt is kept', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Summarise the weather.' }],
        ['h', 'httpRequest', { url: WEATHER_URL, method: 'GET' }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'h'], ['h', 'o']],
    ),
    { prompt: `Fetch the weather from ${WEATHER_URL}. Summarise it.`, role: 'custom', documentIds: [] },
  )
  assert.ok(workflow.nodes.some((n) => n.type === 'httpRequest'), 'sentence-final URL must still match')
  assert.deepStrictEqual(pruned, [], JSON.stringify(pruned))
})

test('prune N4: a different URL in the prompt does not save an invented node URL', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Classify the support request.' }],
        ['a', 'api', { url: INVENTED_URL }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'a'], ['a', 'o']],
    ),
    { prompt: `Classify support requests and send them to ${USER_URL}.`, role: 'custom', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.type === 'api'), 'the invented URL must go even though another URL was supplied')
  assert.ok(pruned.some((p) => p.type === 'api' && p.reason.includes(INVENTED_URL)), JSON.stringify(pruned))
  assertConnected(workflow, 'different URL supplied')
})

test('prune N4: a placeholder URL is still dropped even when named in the prompt', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Draft a reply.' }],
        ['a', 'api', { url: 'https://api.example.com/send-email' }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'a'], ['a', 'o']],
    ),
    { prompt: 'Draft a reply and send it via https://api.example.com/send-email.', role: 'writer', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.type === 'api'), 'placeholder is never a real endpoint')
  assert.ok(pruned.some((p) => p.type === 'api' && p.reason.includes('placeholder')), JSON.stringify(pruned))
  assertConnected(workflow, 'placeholder in prompt')
})

test('prune N4: userSuppliedUrls keeps a URL the prompt never names (canvas / credential leg)', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Classify the support request.' }],
        ['a', 'api', { url: USER_URL }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'a'], ['a', 'o']],
    ),
    {
      prompt: 'Classify support requests and notify the team.',
      role: 'custom',
      documentIds: [],
      userSuppliedUrls: [USER_URL],
    },
  )
  assert.ok(workflow.nodes.some((n) => n.type === 'api'), 'an explicitly user-supplied URL must be kept')
  assert.deepStrictEqual(pruned, [], JSON.stringify(pruned))
  // Without the explicit list the same node is invented and goes.
  const dropped = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Classify the support request.' }],
        ['a', 'api', { url: USER_URL }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'a'], ['a', 'o']],
    ),
    { prompt: 'Classify support requests and notify the team.', role: 'custom', documentIds: [] },
  )
  assert.ok(!dropped.workflow.nodes.some((n) => n.type === 'api'), 'without userSuppliedUrls the node URL is invented')
})

test('prune N4: an invented httpRequest URL is dropped the same way as an api URL', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['h', 'httpRequest', { url: INVENTED_URL, method: 'POST' }],
        ['l', 'llm', { systemPrompt: 'Summarise the reply.' }],
        ['o', 'output'],
      ],
      [['t', 'h'], ['h', 'l'], ['l', 'o']],
    ),
    { prompt: 'Call the support API and summarise the reply.', role: 'custom', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.type === 'httpRequest'), 'invented httpRequest must be dropped')
  assert.ok(pruned.some((p) => p.type === 'httpRequest' && p.reason.includes('no web address was supplied')))
  assert.deepStrictEqual(edgePairs(workflow), [['t', 'l'], ['l', 'o']])
  assertConnected(workflow, 'invented httpRequest')
})

// ─── Handler: N4 on the AI path + N2 persona on all three paths ──────

async function postGenerate(prompt, extraBody) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

test('generate AI N4: invented api.agentflow.com URL dropped, step named, persona whole', async () => {
  llmFake.__setText(
    asDesign(SUPPORT_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Classify the support request.' } },
        { id: 'a', type: 'api', config: { url: INVENTED_URL } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'l'], ['l', 'a'], ['a', 'o']],
    }),
  )
  const { res, body } = await postGenerate(SUPPORT_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.ok(!body.workflow.nodes.some((n) => n.type === 'api'), 'invented api node must not ship')
  assert.ok(!JSON.stringify(body.workflow).includes('api.agentflow.com'), 'invented URL must ship nowhere')
  assert.deepStrictEqual(nodeTypes(body.workflow), ['trigger', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(body.workflow), [['t', 'l'], ['l', 'o']])
  assertConnected(body.workflow, 'AI invented URL')
  assert.ok(String(body.warning).includes('"Api" (api)'), JSON.stringify(body.warning))
  assert.ok(String(body.warning).includes('no web address was supplied'), JSON.stringify(body.warning))
  assert.ok(String(body.warning).includes(INVENTED_URL), JSON.stringify(body.warning))
  assertWholePersona(body.persona, 'AI invented-URL response')
  assert.ok(!body.persona.systemPrompt.includes('api.agentflow.com'), 'persona must never carry the invented URL')
  assert.strictEqual(llmFake.__calls().length, 1, 'a clean AI workflow takes exactly one model call')
})

test('generate AI N4: user-supplied URL in the prompt is kept, persona whole and URL-free', async () => {
  llmFake.__setText(
    asDesign(SUPPORT_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Draft a reply.' } },
        { id: 'a', type: 'api', config: { url: USER_URL } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'l'], ['l', 'a'], ['a', 'o']],
    }),
  )
  const prompt = `When a support ticket arrives, send a notification to ${USER_URL} and draft a reply first.`
  const { res, body } = await postGenerate(prompt)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const api = body.workflow.nodes.find((n) => n.type === 'api')
  assert.ok(api, 'user-supplied api node must ship')
  assert.strictEqual(api.config.url, USER_URL, JSON.stringify(body.workflow.nodes))
  assert.deepStrictEqual(edgePairs(body.workflow), [['t', 'l'], ['l', 'a'], ['a', 'o']])
  assertConnected(body.workflow, 'AI user-supplied URL')
  assert.strictEqual(body.warning, undefined, JSON.stringify(body.warning))
  assertWholePersona(body.persona, 'AI user-supplied-URL response')
  // Even a user-supplied URL never belongs in a persona (SEC1 scrub).
  assert.ok(!body.persona.systemPrompt.includes('hooks.acme-corp.com'), 'persona must never carry a URL')
  assert.ok(!body.persona.name.includes('hooks'), JSON.stringify(body.persona))
})

test('generate AI N4: invented httpRequest URL dropped on the AI path', async () => {
  llmFake.__setText(
    asDesign(SUPPORT_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'h', type: 'httpRequest', config: { url: INVENTED_URL, method: 'POST' } },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Summarise the reply.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'h'], ['h', 'l'], ['l', 'o']],
    }),
  )
  const { res, body } = await postGenerate('Call the support API and summarise the reply.')
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.ok(!body.workflow.nodes.some((n) => n.type === 'httpRequest'), 'invented httpRequest must not ship')
  assert.ok(String(body.warning).includes('no web address was supplied'), JSON.stringify(body.warning))
  assertWholePersona(body.persona, 'AI invented-httpRequest response')
})

test('generate template N2: fallback returns a whole persona and no resurrected api node', async () => {
  // The templates carry no api node with a URL (A5 dropped the
  // support-email api node); the fallback must not resurrect one.
  for (const template of WORKFLOW_TEMPLATES) {
    for (const node of template.graph.nodes) {
      assert.ok(node.type !== 'api' && node.type !== 'httpRequest', `template ${template.id} must carry no api/httpRequest node`)
    }
  }
  llmFake.__setOk(false)
  try {
    const { res, body } = await postGenerate('make an agent that greets visitors')
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assert.ok(!body.workflow.nodes.some((n) => n.type === 'api' || n.type === 'httpRequest'))
    assertWholePersona(body.persona, 'template fallback response')
  } finally {
    llmFake.__setOk(true)
  }
})

test('generate mock N2: mock path returns a whole persona', async () => {
  process.env.NEXT_PUBLIC_MOCK_LLM = 'true'
  try {
    const { res, body } = await postGenerate('make an agent that greets visitors')
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assertWholePersona(body.persona, 'mock response')
  } finally {
    delete process.env.NEXT_PUBLIC_MOCK_LLM
  }
})

test('generate SEC1: a pasted key and URL never land in the persona', async () => {
  llmFake.__setText(
    asDesign(SUPPORT_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Classify the support request.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'l'], ['l', 'o']],
    }),
  )
  const prompt =
    'Build a support agent. Our webhook is https://hooks.acme-corp.com/notify and the key is api_key=TESTKEY0000000000000000'
  const { res, body } = await postGenerate(prompt)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assertWholePersona(body.persona, 'SEC1 response')
  for (const field of ['name', 'greeting', 'tone', 'systemPrompt']) {
    assert.ok(!body.persona[field].includes('hooks.acme-corp.com'), `persona.${field} must not carry the pasted URL`)
    assert.ok(!body.persona[field].includes('TESTKEY'), `persona.${field} must not carry the pasted key`)
  }
})
