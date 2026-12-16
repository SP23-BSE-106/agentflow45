/**
 * Agent-identity sensible-workflow tests (A7, Lane E).
 *
 * Fixed behaviour under test:
 * - `pruneWorkflow` (pure, no LLM call) drops the steps that do not fit
 *   the agent and re-wires the edges so every remaining node is
 *   connected and trigger → … → output reads end to end:
 *   . a `rag` node goes when the agent has no documents, no knowledge
 *     role, and the prompt is not a document question;
 *   . an `api` / `httpRequest` node goes when its URL is empty or a
 *     placeholder (including one `stripPlaceholderApiUrls` emptied);
 *   . a `code` node with no code goes;
 *   . a node no trigger can reach goes.
 *   Trigger and output are never dropped, and a graph left with no
 *   `llm` node gets a minimal reply step inserted (never a
 *   trigger → output-only graph for a conversational agent).
 * - Knowledge roles keep RAG with no documents: researcher,
 *   fact_checker, analyst. A document question keeps RAG for any role.
 * - `validateGeneratedWorkflow` rejects a disconnected graph (a node
 *   in no edge, or no trigger → output path) — the safety net that
 *   sends a broken AI workflow to the template fallback.
 * - The generate handler applies pruning AFTER the fidelity retry on
 *   all three paths (AI, template fallback, mock). Fidelity is the
 *   pre-prune report (what was produced vs requested); the warning
 *   names what pruning deliberately removed, following the stripped-URL
 *   pattern. Pruning never triggers another model call.
 */
'use strict'

const { ObjectId } = require('mongodb')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const generate = require('@/app/api/agents/generate/handler')
const {
  validateGeneratedWorkflow,
  generateWithFidelityRetry,
  expandCompactWorkflow,
} = require('@/lib/workflow/generate')
const { pruneWorkflow, pruneWarningText, KNOWLEDGE_ROLES } = require('@/lib/workflow/pruneWorkflow')
const { deriveRole } = require('@/lib/workflow/persona')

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

const GREETER_PROMPT = 'make an agent that greets visitors'
const GREETER_GRAPH = () =>
  graph(
    [
      ['t', 'trigger'],
      ['r', 'rag', { topK: 3 }],
      ['l', 'llm', { systemPrompt: 'Greet visitors politely.' }],
      ['o', 'output'],
    ],
    [['t', 'r'], ['r', 'l'], ['l', 'o']],
  )

// ─── pruneWorkflow: rag ───────────────────────────────────────────────

test('prune: greeter with no documents loses rag, trigger→llm→output only', async () => {
  const { workflow, pruned, addedLlm } = pruneWorkflow(GREETER_GRAPH(), {
    prompt: GREETER_PROMPT,
    role: 'custom',
    documentIds: [],
  })
  assert.deepStrictEqual(nodeTypes(workflow), ['trigger', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(workflow), [['t', 'l'], ['l', 'o']])
  assert.strictEqual(pruned.length, 1, JSON.stringify(pruned))
  assert.strictEqual(pruned[0].type, 'rag')
  assert.strictEqual(addedLlm, false)
  assertConnected(workflow, 'greeter')
  assert.ok(
    pruneWarningText(pruned, addedLlm).includes('"Rag" (rag)'),
    'warning must name the removed rag step',
  )
})

test('prune: shop helper without documents gets no rag node', async () => {
  const { workflow } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['r', 'rag', { topK: 3 }],
        ['l', 'llm', { systemPrompt: 'Answer shop questions.' }],
        ['o', 'output'],
      ],
      [['t', 'r'], ['r', 'l'], ['l', 'o']],
    ),
    { prompt: 'help shoppers find shoes in our store', role: 'custom', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.type === 'rag'), 'shop helper must ship no rag node')
  assert.deepStrictEqual(nodeTypes(workflow), ['trigger', 'llm', 'output'])
  assertConnected(workflow, 'shop helper')
})

test('prune: knowledge role keeps rag with no documents', async () => {
  assert.ok(KNOWLEDGE_ROLES.has('researcher'), 'researcher must be a knowledge role')
  assert.ok(KNOWLEDGE_ROLES.has('fact_checker'), 'fact_checker must be a knowledge role')
  assert.ok(KNOWLEDGE_ROLES.has('analyst'), 'analyst must be a knowledge role')
  assert.ok(!KNOWLEDGE_ROLES.has('custom'), 'custom must not be a knowledge role')
  assert.ok(!KNOWLEDGE_ROLES.has('reviewer'), 'reviewer must not be a knowledge role')
  assert.strictEqual(deriveRole('research our competitors and summarise the findings'), 'researcher')
  for (const role of ['researcher', 'fact_checker', 'analyst']) {
    const { workflow, pruned } = pruneWorkflow(GREETER_GRAPH(), {
      prompt: 'research our competitors and summarise the findings',
      role,
      documentIds: [],
    })
    assert.ok(workflow.nodes.some((n) => n.type === 'rag'), `${role} must keep its rag node`)
    assert.deepStrictEqual(pruned, [], `${role} must prune nothing: ${JSON.stringify(pruned)}`)
    assertConnected(workflow, role)
  }
})

test('prune: document question keeps rag for any role', async () => {
  const { workflow, pruned } = pruneWorkflow(GREETER_GRAPH(), {
    prompt: 'answer questions from my uploaded documents about refunds',
    role: 'custom',
    documentIds: [],
  })
  assert.ok(workflow.nodes.some((n) => n.type === 'rag'), 'document question must keep rag')
  assert.deepStrictEqual(pruned, [], JSON.stringify(pruned))
})

test('prune: verified documents keep rag for a non-knowledge role', async () => {
  const { workflow, pruned } = pruneWorkflow(GREETER_GRAPH(), {
    prompt: GREETER_PROMPT,
    role: 'custom',
    documentIds: ['cccccccccccccccccccccccc'],
  })
  assert.ok(workflow.nodes.some((n) => n.type === 'rag'), 'attached documents must keep rag')
  assert.deepStrictEqual(pruned, [], JSON.stringify(pruned))
  // A rag node already scoped to a documentId is document-backed too.
  const scoped = GREETER_GRAPH()
  scoped.nodes.find((n) => n.type === 'rag').config.documentId = 'cccccccccccccccccccccccc'
  const kept = pruneWorkflow(scoped, { prompt: GREETER_PROMPT, role: 'custom', documentIds: [] })
  assert.ok(kept.workflow.nodes.some((n) => n.type === 'rag'), 'scoped rag must be kept')
})

// ─── pruneWorkflow: api / httpRequest / code ──────────────────────────

test('prune: api node with a placeholder URL is dropped and edges rewired', async () => {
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
    { prompt: 'draft a reply and send it by email', role: 'writer', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.type === 'api'), 'placeholder api node must be dropped')
  assert.deepStrictEqual(nodeTypes(workflow), ['trigger', 'llm', 'output'])
  // The llm predecessor now connects straight to the output successor.
  assert.deepStrictEqual(edgePairs(workflow), [['t', 'l'], ['l', 'o']])
  assert.strictEqual(pruned.length, 1, JSON.stringify(pruned))
  assert.ok(pruned[0].reason.includes('https://api.example.com/send-email'), JSON.stringify(pruned))
  assert.ok(pruneWarningText(pruned, false).includes('https://api.example.com/send-email'))
  assertConnected(workflow, 'placeholder api')
})

test('prune: api node with an empty URL is dropped (the stripPlaceholderApiUrls shape)', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Classify the support request.' }],
        ['a', 'api', { url: '' }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'a'], ['a', 'o']],
    ),
    { prompt: 'classify support requests and notify the team', role: 'custom', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.type === 'api'), 'empty-URL api node must be dropped, not left empty')
  assert.deepStrictEqual(edgePairs(workflow), [['t', 'l'], ['l', 'o']])
  assert.strictEqual(pruned[0].reason, 'no URL configured')
  assertConnected(workflow, 'empty-URL api')
})

test('prune: httpRequest with a placeholder URL is dropped; a real URL is kept', async () => {
  const dropped = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['h', 'httpRequest', { url: 'https://api.example.com/send', method: 'POST' }],
        ['l', 'llm', { systemPrompt: 'Summarise the reply.' }],
        ['o', 'output'],
      ],
      [['t', 'h'], ['h', 'l'], ['l', 'o']],
    ),
    { prompt: 'call the webhook and summarise the reply', role: 'custom', documentIds: [] },
  )
  assert.ok(!dropped.workflow.nodes.some((n) => n.type === 'httpRequest'))
  assert.deepStrictEqual(edgePairs(dropped.workflow), [['t', 'l'], ['l', 'o']])

  const kept = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['h', 'httpRequest', { url: 'https://api.open-meteo.com/v1/forecast', method: 'GET' }],
        ['l', 'llm', { systemPrompt: 'Summarise the weather.' }],
        ['o', 'output'],
      ],
      [['t', 'h'], ['h', 'l'], ['l', 'o']],
    ),
    { prompt: 'fetch the weather from https://api.open-meteo.com/v1/forecast and summarise it', role: 'custom', documentIds: [] },
  )
  assert.ok(kept.workflow.nodes.some((n) => n.type === 'httpRequest'), 'real URL must be kept')
  assert.deepStrictEqual(kept.pruned, [], JSON.stringify(kept.pruned))
})

test('prune: code node with no code is dropped; a code node with code is kept', async () => {
  const dropped = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['c', 'code', {}],
        ['l', 'llm', { systemPrompt: 'Answer.' }],
        ['o', 'output'],
      ],
      [['t', 'c'], ['c', 'l'], ['l', 'o']],
    ),
    { prompt: 'answer the question', role: 'custom', documentIds: [] },
  )
  assert.ok(!dropped.workflow.nodes.some((n) => n.type === 'code'))
  assert.deepStrictEqual(edgePairs(dropped.workflow), [['t', 'l'], ['l', 'o']])

  const kept = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['c', 'code', { code: 'return items;' }],
        ['l', 'llm', { systemPrompt: 'Answer.' }],
        ['o', 'output'],
      ],
      [['t', 'c'], ['c', 'l'], ['l', 'o']],
    ),
    { prompt: 'answer the question', role: 'custom', documentIds: [] },
  )
  assert.ok(kept.workflow.nodes.some((n) => n.type === 'code'), 'code with code must be kept')
})

// ─── pruneWorkflow: re-wiring, reachability, llm guarantee ───────────

test('prune: consecutive dropped nodes are bypassed transitively', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['r', 'rag', { topK: 3 }],
        ['a', 'api', { url: '' }],
        ['l', 'llm', { systemPrompt: 'Answer.' }],
        ['o', 'output'],
      ],
      [['t', 'r'], ['r', 'a'], ['a', 'l'], ['l', 'o']],
    ),
    { prompt: 'answer the question', role: 'custom', documentIds: [] },
  )
  assert.deepStrictEqual(nodeTypes(workflow), ['trigger', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(workflow), [['t', 'l'], ['l', 'o']])
  assert.strictEqual(pruned.length, 2, JSON.stringify(pruned))
  assertConnected(workflow, 'chained drops')
})

test('prune: a node no trigger can reach is dropped', async () => {
  const { workflow, pruned } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Answer.' }],
        ['o', 'output'],
        ['x', 'code', { code: 'return items;' }],
      ],
      [['t', 'l'], ['l', 'o']],
    ),
    { prompt: 'answer the question', role: 'custom', documentIds: [] },
  )
  assert.ok(!workflow.nodes.some((n) => n.id === 'x'), 'orphan node must be dropped')
  assert.ok(pruned.some((p) => p.id === 'x' && p.reason.includes('not connected')))
  assertConnected(workflow, 'orphan')
})

test('prune: no llm left means a reply step is inserted, never trigger→output only', async () => {
  const { workflow, pruned, addedLlm } = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['r', 'rag', { topK: 3 }],
        ['o', 'output'],
      ],
      [['t', 'r'], ['r', 'o']],
    ),
    { prompt: GREETER_PROMPT, role: 'custom', documentIds: [] },
  )
  assert.strictEqual(addedLlm, true, 'a reply step must be added')
  assert.deepStrictEqual(nodeTypes(workflow), ['trigger', 'output', 'llm'])
  assert.deepStrictEqual(edgePairs(workflow), [['t', 'llm'], ['llm', 'o']])
  assert.ok(pruned.some((p) => p.type === 'rag'))
  assert.ok(pruneWarningText(pruned, addedLlm).includes('Added a reply step'))
  assertConnected(workflow, 'inserted llm')
})

test('prune: input graph is not mutated and nothing pruned means an empty warning', async () => {
  const input = graph(
    [
      ['t', 'trigger'],
      ['l', 'llm', { systemPrompt: 'Answer.' }],
      ['o', 'output'],
    ],
    [['t', 'l'], ['l', 'o']],
  )
  const before = JSON.stringify(input)
  const { workflow, pruned, addedLlm } = pruneWorkflow(input, {
    prompt: 'answer the question',
    role: 'custom',
    documentIds: [],
  })
  assert.strictEqual(JSON.stringify(input), before, 'pruneWorkflow must not mutate its input')
  assert.deepStrictEqual(pruned, [])
  assert.strictEqual(addedLlm, false)
  assert.strictEqual(pruneWarningText(pruned, addedLlm), '')
  assert.deepStrictEqual(workflow, input)
})

// ─── validateGeneratedWorkflow: connectivity safety net ───────────────

test('validate: a dangling-node graph is rejected, a connected graph passes', async () => {
  const dangling = graph(
    [
      ['t', 'trigger'],
      ['l', 'llm', { systemPrompt: 'Answer.' }],
      ['o', 'output'],
      ['c', 'code', { code: 'return items;' }],
    ],
    [['t', 'l'], ['l', 'o']],
  )
  const danglingError = validateGeneratedWorkflow(dangling, 'answer the question')
  assert.ok(danglingError && danglingError.includes('not connected'), JSON.stringify(danglingError))

  const noPath = graph(
    [
      ['t', 'trigger'],
      ['a', 'api', { url: 'https://hooks.example.org/notify' }],
      ['o', 'output'],
    ],
    [['t', 'a'], ['a', 't'], ['o', 'o']],
  )
  const noPathError = validateGeneratedWorkflow(noPath, 'notify the team')
  assert.ok(noPathError && noPathError.includes('no path'), JSON.stringify(noPathError))

  const connected = graph(
    [
      ['t', 'trigger'],
      ['h', 'httpRequest', { url: 'https://api.open-meteo.com/v1/forecast', method: 'GET' }],
      ['l', 'llm', { systemPrompt: 'Summarise the weather.' }],
      ['o', 'output'],
    ],
    [['t', 'h'], ['h', 'l'], ['l', 'o']],
  )
  assert.strictEqual(validateGeneratedWorkflow(connected, 'Fetch the weather and summarise it.'), null)
})

// ─── Handler: all three paths return pruned workflows ─────────────────

async function postGenerate(prompt, extraBody) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

const GREETER_DESIGN = {
  name: 'Greet Visitor Agent',
  role: 'custom',
  greeting: "Hello! I'm Greet Visitor Agent, your friendly greeter.",
  tone: 'warm and friendly',
  systemPrompt:
    'You are Greet Visitor Agent, a custom agent. Greet visitors politely and warmly.',
  assumptions: [],
}
// The researcher twin of the greeter design: same workflow, knowledge
// role — the document-question / knowledge-role tests need the persona
// role to be 'researcher' for rag to survive pruning.
const GREETER_RESEARCHER_DESIGN = {
  ...GREETER_DESIGN,
  role: 'researcher',
  systemPrompt:
    'You are Greet Visitor Agent, a researcher. Greet visitors politely and help with their questions.',
}
/** Wrap a compact workflow in a design object, as the model now returns. */
function asDesign(design, workflow) {
  return JSON.stringify({ ...design, workflow })
}
const GREETER_WORKFLOW = {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'r', type: 'rag', config: { topK: 3 } },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Greet visitors politely.' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'r'], ['r', 'l'], ['l', 'o']],
}
const GREETER_AI_COMPACT = asDesign(GREETER_DESIGN, GREETER_WORKFLOW)
const GREETER_AI_RESEARCHER = asDesign(GREETER_RESEARCHER_DESIGN, GREETER_WORKFLOW)

test('generate AI: greeter ships trigger→llm→output only, rag pruned and named', async () => {
  llmFake.__setText(GREETER_AI_COMPACT)
  const { res, body } = await postGenerate(GREETER_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  // P6: the generated workflow contains only nodes that fit the role.
  assert.deepStrictEqual(nodeTypes(body.workflow), ['trigger', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(body.workflow), [['t', 'l'], ['l', 'o']])
  assertConnected(body.workflow, 'AI greeter')
  assert.ok(String(body.warning).includes('Removed'), JSON.stringify(body.warning))
  assert.ok(String(body.warning).includes('(rag)'), JSON.stringify(body.warning))
  // Pruning runs after the fidelity retry: the extra rag trips one
  // fidelity retry (2 model calls), pruning itself adds no call.
  assert.strictEqual(llmFake.__calls().length, 2, JSON.stringify(llmFake.__calls().length))
})

test('generate AI: placeholder api node is dropped, not left empty, with no retry loop', async () => {
  llmFake.__setText(
    asDesign(
      {
        name: 'Inbox Reply Agent',
        role: 'custom',
        greeting: "Hello! I'm Inbox Reply Agent, ready to draft your replies.",
        tone: 'professional and careful',
        systemPrompt:
          'You are Inbox Reply Agent, a custom agent. Watch the support inbox, read the attached help files, draft replies, and send them after a person checks them.',
        assumptions: [],
      },
      {
        nodes: [
          { id: 't', type: 'trigger' },
          { id: 'r', type: 'rag', config: { topK: 3 } },
          { id: 'l', type: 'llm', config: { systemPrompt: 'Draft a reply.' } },
          { id: 'c', type: 'condition', config: { condition: { field: 'state', operator: 'contains', value: 'ok' } } },
          { id: 'a', type: 'api', config: { url: 'https://api.example.com/send-email' } },
          { id: 'o', type: 'output' },
        ],
        edges: [['t', 'r'], ['r', 'l'], ['l', 'c'], ['c', 'a'], ['a', 'o']],
      },
    ),
  )
  const { res, body } = await postGenerate(
    'Build an agent that watches our support inbox, reads the attached help files for the answer, drafts a reply, asks a person to check it before sending, and then sends it.',
  )
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.ok(!body.workflow.nodes.some((n) => n.type === 'api'), 'placeholder api must be dropped, not kept empty')
  // RAG stays (document question), the condition's send branch is
  // re-wired straight to the output.
  assert.deepStrictEqual(nodeTypes(body.workflow), ['trigger', 'rag', 'llm', 'condition', 'output'])
  assert.deepStrictEqual(edgePairs(body.workflow), [['t', 'r'], ['r', 'l'], ['l', 'c'], ['c', 'o']])
  assertConnected(body.workflow, 'AI placeholder api')
  assert.ok(String(body.warning).includes('https://api.example.com/send-email'), JSON.stringify(body.warning))
  assert.ok(String(body.warning).includes('Placeholder URL removed'), JSON.stringify(body.warning))
  assert.strictEqual(llmFake.__calls().length, 1, 'a clean AI workflow takes exactly one model call')
})

test('generate AI: document question keeps rag; knowledge role keeps rag with no documents', async () => {
  // The researcher design: the persona role is what pruning reads, so
  // the knowledge-role leg needs a researcher design, not the greeter's.
  llmFake.__setText(GREETER_AI_RESEARCHER)
  const docPrompt = 'Answer questions from my uploaded documents about our refund policy.'
  const doc = await postGenerate(docPrompt)
  assert.strictEqual(doc.body.source, 'ai', JSON.stringify(doc.body))
  assert.ok(doc.body.workflow.nodes.some((n) => n.type === 'rag'), 'document question must keep rag')
  assert.deepStrictEqual(nodeTypes(doc.body.workflow), ['trigger', 'rag', 'llm', 'output'])
  assert.strictEqual(doc.body.warning, undefined, JSON.stringify(doc.body.warning))

  llmFake.__setText(GREETER_AI_RESEARCHER)
  const researcher = await postGenerate('research our competitors and summarise the findings')
  assert.strictEqual(researcher.body.source, 'ai', JSON.stringify(researcher.body))
  assert.ok(researcher.body.workflow.nodes.some((n) => n.type === 'rag'), 'researcher must keep rag')
})

test('generate AI: prune runs after the fidelity retry helper, on its final workflow', async () => {
  const attempt = async () => {
    const expanded = expandCompactWorkflow(JSON.parse(GREETER_AI_COMPACT))
    if ('error' in expanded) return { error: expanded.error }
    return { workflow: expanded.workflow }
  }
  const result = await generateWithFidelityRetry(GREETER_PROMPT, attempt)
  assert.ok(!('error' in result), JSON.stringify(result))
  assert.strictEqual(result.attempts, 2, 'the extra rag trips exactly one fidelity retry')
  const { workflow } = pruneWorkflow(result.workflow, {
    prompt: GREETER_PROMPT,
    role: 'custom',
    documentIds: [],
  })
  assert.deepStrictEqual(nodeTypes(workflow), ['trigger', 'llm', 'output'])
  assertConnected(workflow, 'retry + prune')
})

test('generate fallback: greeter via the template path ships no rag node', async () => {
  llmFake.__setOk(false)
  const { res, body } = await postGenerate(GREETER_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.deepStrictEqual(nodeTypes(body.workflow), ['trigger', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(body.workflow), [['trigger_1', 'llm_1'], ['llm_1', 'output_1']])
  assertConnected(body.workflow, 'fallback greeter')
  // Bug 4: greeter gets the small chat sample — no rag step to remove.
  assert.ok(String(body.workflow.name).startsWith('Sample:'), JSON.stringify(body.workflow.name))
  llmFake.__setOk(true)
})

test('generate fallback: document prompt via the template path keeps rag', async () => {
  llmFake.__setOk(false)
  const { body } = await postGenerate('Answer questions from my uploaded documents about refunds.')
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.ok(body.workflow.nodes.some((n) => n.type === 'rag'), 'fallback for a document prompt must keep rag')
  assertConnected(body.workflow, 'fallback document')
  llmFake.__setOk(true)
})

test('generate mock: greeter via the mock path ships no rag node', async () => {
  process.env.NEXT_PUBLIC_MOCK_LLM = 'true'
  try {
    const { res, body } = await postGenerate(GREETER_PROMPT)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assert.deepStrictEqual(nodeTypes(body.workflow), ['trigger', 'llm', 'output'])
    assertConnected(body.workflow, 'mock greeter')
    assert.ok(String(body.workflow.name).startsWith('Sample:'), JSON.stringify(body.workflow.name))
  } finally {
    delete process.env.NEXT_PUBLIC_MOCK_LLM
  }
})

const DOC_ID = 'cccccccccccccccccccccccc'

async function seedDocument(id, userId) {
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: new ObjectId(id),
    userId,
    name: 'Help.pdf',
    source: { type: 'file', filename: 'Help.pdf' },
    preview: 'Help...',
    createdAt: new Date(),
  })
}

test('generate AI: verified documentIds keep rag on the shop helper', async () => {
  await seedDocument(DOC_ID, jwtFake.USER_A_ID)
  llmFake.__setText(GREETER_AI_COMPACT)
  const { res, body } = await postGenerate('help shoppers find shoes in our store', {
    documentIds: [DOC_ID],
  })
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.ok(rag, 'shop helper with a document must keep rag')
  assert.strictEqual(rag.config.documentId, DOC_ID, JSON.stringify(body.workflow.nodes))
  assert.deepStrictEqual(body.documents, { scoped: [DOC_ID], missing: [] })
})
