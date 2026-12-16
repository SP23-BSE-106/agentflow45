/**
 * Support-generate tests (Job 2, Lane D — D6).
 *
 * Fixed behaviour under test:
 * - `buildSupportWorkflow` emits the 10-node support shape from
 *   Zohaib's prompt (and for support intent generally): trigger →
 *   greet → suggest → classify → condition chain → rag → answer →
 *   output, with a clarify branch for route D. The chain is eight
 *   binary legacy condition nodes — one `contains` test per label,
 *   because the condition grammar tests a single value per node —
 *   so the shape is 15 nodes, not 10; the prompt's "10 nodes" is the
 *   shape family (trigger, greet, suggest, classify, conditions, rag,
 *   answer, clarify, output). Legacy node types only.
 * - `isSupportPrompt` is two-legged (a support word AND a Q&A /
 *   knowledge signal), so "send it to support" prompts (agent-naming
 *   N4, R0A inbox watcher) keep their notification shape.
 * - Fidelity counts the classifier/condition/suggest/greet nodes as
 *   requested steps for a support prompt — never "added steps not
 *   requested" — and 'send' inside a support prompt is message
 *   routing, not an api step.
 * - Prune (A7) keeps the support shape whole for a support /
 *   researcher role (and for a graph that already carries the role
 *   markers, even with a 'custom' role and no documents); the N4
 *   invented-URL guard still drops api nodes.
 * - The support-email template is the new shape; faq-knowledge is
 *   untouched. All three generate paths (AI, template fallback, mock)
 *   produce the shape for a support prompt; a marker-less AI workflow
 *   for a support prompt falls back to the template shape instead of
 *   shipping marker-less as source 'ai'.
 * - Executability (read-only use of the real `executeWorkflow`): the
 *   classifier node replaced by a `set` node emitting the classifier
 *   contract text proves the condition chain routes to rag (route A)
 *   and to clarify (route D). The substitution is documented in the
 *   test: the real classifier is an llm node whose output Lane A
 *   parses into the same three lines.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const generate = require('@/app/api/agents/generate/handler')
const { executeWorkflow } = require('@/lib/workflow/executor')
const {
  buildSupportWorkflow,
  isSupportPrompt,
  validateGeneratedWorkflow,
  validateSupportShape,
  validateWorkflowConnectivity,
  expandCompactWorkflow,
  fidelityCheck,
  fidelityHasMismatch,
  extractRequestedSteps,
  SUPPORT_CONDITIONS,
} = require('@/lib/workflow/generate')
const { pruneWorkflow } = require('@/lib/workflow/pruneWorkflow')
const { WORKFLOW_TEMPLATES } = require('@/lib/workflow/templates')

// Short support prompt carrying the p1 prompt's key elements: greeting,
// suggested questions, classification, routing, RAG with citations,
// honest refusal. (The full 9,140-char p1 prompt is the acceptance
// spec; this prompt exercises the same detection + shape.)
const SUPPORT_PROMPT =
  'Build a fully functional AI Customer Support Agent for AgentFlow. ' +
  'Greet the user warmly when they open the chat. ' +
  'Generate 4-6 suggested questions from the Knowledge Base documents. ' +
  'Classify each message into billing, refunds, free trials, pricing, company policies, ' +
  'account issues, general product questions, technical support, or other/unknown, and route it: ' +
  'policy questions must retrieve from the RAG Knowledge Base before answering, ' +
  'with citations naming the source document. ' +
  'When information is unavailable, say so plainly instead of guessing.'

const SHORT_SUPPORT_PROMPT =
  'Create a customer support agent that reads uploaded documents, works out what the customer wants, ' +
  'looks in your files for the answer, and drafts a personal reply.'

// "Send it to support" prompts — support words, notification intent,
// NOT the support Q&A workflow. Pinned here so the two-legged rule
// cannot drift back to a bare 'support' match.
const SEND_TO_SUPPORT_PROMPTS = [
  'Build an AI Customer Support Agent that classifies support requests and sends them to the support API.',
  'Classify support requests and send them to the support team.',
  'Classify support requests and notify the team.',
  'Call the support API and summarise the reply.',
  'When a support ticket arrives, send a notification and draft a reply first.',
  'Build an agent that watches our support inbox, reads the attached help files for the answer, drafts a reply, asks a person to check it before sending, and then sends it.',
  'Answer questions from my uploaded documents about our refund policy.',
]

const EXPECTED_NODE_IDS = [
  't', 'greet', 'suggest', 'classify',
  'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8',
  'rag', 'answer', 'clarify', 'out',
]
const EXPECTED_TYPES = [
  'trigger', 'llm', 'llm', 'llm',
  'condition', 'condition', 'condition', 'condition',
  'condition', 'condition', 'condition', 'condition',
  'rag', 'llm', 'llm', 'output',
]
const LEGACY_TYPES = new Set(['trigger', 'llm', 'rag', 'condition', 'output'])

function nodeById(workflow, id) {
  return workflow.nodes.find((n) => n.id === id)
}

function assertConnected(workflow, label) {
  const degree = new Map(workflow.nodes.map((n) => [n.id, 0]))
  for (const edge of workflow.edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1)
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
  }
  for (const node of workflow.nodes) {
    assert.ok((degree.get(node.id) ?? 0) > 0, `${label}: node ${node.id} is in no edge`)
  }
  assert.strictEqual(validateWorkflowConnectivity(workflow), null, `${label}: connectivity check failed`)
}

async function postGenerate(prompt, extraBody) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

// ─── isSupportPrompt: the two-legged rule ─────────────────────────────

test('support: isSupportPrompt fires on the support workflow, not on send-to-support prompts', async () => {
  assert.strictEqual(isSupportPrompt(SUPPORT_PROMPT), true, 'full support prompt must match')
  assert.strictEqual(isSupportPrompt(SHORT_SUPPORT_PROMPT), true, 'short support Q&A prompt must match')
  assert.strictEqual(
    isSupportPrompt('AI Customer Support Agent — Workflow Instructions. Greet the user, generate Suggested Questions from the Knowledge Base, Intent Classification, RAG retrieval with citations.'),
    true,
  )
  for (const prompt of SEND_TO_SUPPORT_PROMPTS) {
    assert.strictEqual(isSupportPrompt(prompt), false, `must NOT match: ${prompt}`)
  }
  assert.strictEqual(isSupportPrompt('make an agent that greets visitors'), false)
  assert.strictEqual(isSupportPrompt('Do something odd.'), false)
})

// ─── The emitted shape ────────────────────────────────────────────────

test('support shape: 15 nodes, legacy types only, all connected, trigger reaches output', async () => {
  const workflow = buildSupportWorkflow()
  assert.deepStrictEqual(workflow.nodes.map((n) => n.id), EXPECTED_NODE_IDS)
  assert.deepStrictEqual(workflow.nodes.map((n) => n.type), EXPECTED_TYPES)
  for (const node of workflow.nodes) {
    assert.ok(LEGACY_TYPES.has(node.type), `node ${node.id} has non-legacy type ${node.type}`)
  }
  assert.strictEqual(workflow.edges.length, 23, JSON.stringify(workflow.edges))
  assertConnected(workflow, 'support shape')
  assert.strictEqual(validateGeneratedWorkflow(workflow, SUPPORT_PROMPT), null)
  assert.strictEqual(validateSupportShape(workflow), null)
})

test('support shape: condition chain order, route config, contains values, true/false edges', async () => {
  const workflow = buildSupportWorkflow()
  const expectedValues = SUPPORT_CONDITIONS.map((c) => c.value)
  assert.deepStrictEqual(
    expectedValues,
    [
      'CATEGORY: billing',
      'CATEGORY: refunds',
      'CATEGORY: free trials',
      'CATEGORY: pricing/subscription plans',
      'CATEGORY: company policies',
      'CATEGORY: account/subscription issues',
      'CATEGORY: general product questions',
      'CATEGORY: technical support',
    ],
  )
  const expectedRoutes = ['A', 'A', 'A', 'A', 'A', 'A', 'B', 'C']
  for (let i = 0; i < 8; i++) {
    const node = nodeById(workflow, `c${i + 1}`)
    assert.ok(node, `c${i + 1} missing`)
    assert.strictEqual(node.type, 'condition')
    assert.deepStrictEqual(node.config.condition, {
      field: 'state',
      operator: 'contains',
      value: expectedValues[i],
    })
    assert.strictEqual(node.config.route, expectedRoutes[i], `c${i + 1} route`)
    const trueEdge = workflow.edges.find((e) => e.source === `c${i + 1}` && e.label === 'true')
    const falseEdge = workflow.edges.find((e) => e.source === `c${i + 1}` && e.label === 'false')
    assert.ok(trueEdge, `c${i + 1} has no true edge`)
    assert.ok(falseEdge, `c${i + 1} has no false edge`)
    assert.strictEqual(trueEdge.target, 'rag', `c${i + 1} true edge must go to rag`)
    assert.strictEqual(
      falseEdge.target,
      i + 1 < 8 ? `c${i + 2}` : 'clarify',
      `c${i + 1} false edge`,
    )
  }
  // Joins: rag → answer → output, clarify → output.
  assert.deepStrictEqual(
    workflow.edges.filter((e) => ['rag', 'answer', 'clarify'].includes(e.source)).map((e) => [e.source, e.target]),
    [['rag', 'answer'], ['answer', 'out'], ['clarify', 'out']],
  )
})

test('support shape: role markers on all four LLM nodes; clarify is the role-less llm', async () => {
  const workflow = buildSupportWorkflow()
  const roles = {}
  for (const node of workflow.nodes.filter((n) => n.type === 'llm')) {
    roles[node.id] = node.config.role
  }
  assert.deepStrictEqual(roles, {
    greet: 'greet',
    suggest: 'suggest',
    classify: 'classify',
    answer: 'answer',
    clarify: undefined,
  })
  assert.strictEqual(nodeById(workflow, 'clarify').config.route, 'D')
})

test('support shape: classifier task phrase carries the exact 3-line format', async () => {
  const workflow = buildSupportWorkflow()
  const task = nodeById(workflow, 'classify').config.systemPrompt
  assert.ok(
    task.includes('CATEGORY: <one of: billing, refunds, free trials, pricing/subscription plans, company policies, account/subscription issues, general product questions, technical support, other/unknown>'),
    `classifier task lacks the exact CATEGORY line: ${task}`,
  )
  assert.ok(task.includes('KB_NEEDED: yes|no'), 'classifier task lacks the KB_NEEDED line')
  assert.ok(task.includes('QUERY: <search query>'), 'classifier task lacks the QUERY line')
  assert.ok(task.includes('exactly these three lines'), 'classifier task must demand exactly three lines')
})

test('support shape: answer cites sources and refuses honestly; suggest is grounded', async () => {
  const workflow = buildSupportWorkflow()
  const answer = nodeById(workflow, 'answer').config.systemPrompt
  assert.ok(answer.includes('Source: <document name>'), 'answer task must require document-name citations')
  assert.ok(
    answer.includes("I'm sorry, but I couldn't find sufficient information about this in the available AgentFlow documentation."),
    'answer task must carry the section-2 refusal',
  )
  assert.ok(
    nodeById(workflow, 'suggest').config.systemPrompt.includes('Do not invent'),
    'suggest task must forbid invented questions',
  )
})

// ─── Fidelity ─────────────────────────────────────────────────────────

test('support fidelity: classifier/condition/suggest/greet count as requested, no false gap', async () => {
  const workflow = buildSupportWorkflow()
  const fidelity = fidelityCheck(SUPPORT_PROMPT, workflow)
  assert.deepStrictEqual(fidelity.requested, ['trigger', 'llm', 'condition', 'rag', 'output'])
  assert.deepStrictEqual(fidelity.present, ['trigger', 'llm', 'condition', 'rag', 'output'])
  assert.deepStrictEqual(fidelity.missing, [])
  assert.deepStrictEqual(fidelity.extra, [])
  assert.strictEqual(fidelityHasMismatch(fidelity), false)
  assert.ok(!extractRequestedSteps(SUPPORT_PROMPT).includes('api'), 'send-routing must not request an api step')
})

test('support fidelity: a short support prompt requests the same steps', async () => {
  assert.deepStrictEqual(
    extractRequestedSteps(SHORT_SUPPORT_PROMPT),
    ['trigger', 'llm', 'condition', 'rag', 'output'],
  )
})

// ─── Prune (A7) ───────────────────────────────────────────────────────

test('support prune: keeps the whole shape for researcher and for custom role with no documents', async () => {
  for (const role of ['researcher', 'custom']) {
    const { workflow, pruned } = pruneWorkflow(buildSupportWorkflow(), {
      prompt: SUPPORT_PROMPT,
      role,
      documentIds: [],
    })
    assert.deepStrictEqual(workflow.nodes.map((n) => n.id), EXPECTED_NODE_IDS, `role ${role} lost nodes`)
    assert.ok(workflow.nodes.some((n) => n.type === 'rag'), `role ${role} lost rag`)
    assert.deepStrictEqual(pruned, [], `role ${role} pruned: ${JSON.stringify(pruned)}`)
    assertConnected(workflow, `pruned support shape (${role})`)
  }
  // The marker leg alone keeps rag: a bare "Build a customer support
  // agent" prompt is not itself a support prompt (no Q&A signal), but
  // the emitted shape's markers declare it a support workflow.
  const { workflow } = pruneWorkflow(buildSupportWorkflow(), {
    prompt: 'Build a customer support agent',
    role: 'custom',
    documentIds: [],
  })
  assert.ok(workflow.nodes.some((n) => n.type === 'rag'), 'marker-carrying shape must keep rag')
})

test('support prune: still drops an invented-URL api node (N4 untouched)', async () => {
  const graph = buildSupportWorkflow()
  graph.nodes.push({
    id: 'a', name: 'Api', type: 'api', description: '', config: { url: 'https://api.agentflow.com/v1/support' },
  })
  graph.edges = graph.edges.filter((e) => !(e.source === 'answer' && e.target === 'out'))
  graph.edges.push(
    { id: 'e-api-1', source: 'answer', target: 'a' },
    { id: 'e-api-2', source: 'a', target: 'out' },
  )
  const { workflow, pruned } = pruneWorkflow(graph, {
    prompt: SUPPORT_PROMPT,
    role: 'researcher',
    documentIds: [],
  })
  assert.ok(!workflow.nodes.some((n) => n.type === 'api'), 'invented api node must go')
  assert.ok(!JSON.stringify(workflow).includes('api.agentflow.com'), 'invented URL must survive nowhere')
  assert.deepStrictEqual(workflow.nodes.map((n) => n.id), EXPECTED_NODE_IDS)
  assert.strictEqual(pruned.length, 1, JSON.stringify(pruned))
  assert.strictEqual(pruned[0].type, 'api')
  assert.ok(pruned[0].reason.includes('no web address was supplied'), JSON.stringify(pruned))
  assertConnected(workflow, 'support shape after N4 prune')
})

// ─── Templates ────────────────────────────────────────────────────────

test('support template: support-email is the new shape; faq-knowledge untouched', async () => {
  const support = WORKFLOW_TEMPLATES.find((t) => t.id === 'support-email')
  assert.ok(support, 'support-email template must exist')
  assert.deepStrictEqual(support.graph.nodes.map((n) => n.id), EXPECTED_NODE_IDS)
  assert.deepStrictEqual(support.graph.nodes.map((n) => n.type), EXPECTED_TYPES)
  assert.ok(!support.graph.nodes.some((n) => n.type === 'api' || n.type === 'httpRequest'), 'no api/httpRequest node')
  assert.strictEqual(validateGeneratedWorkflow(support.graph, SUPPORT_PROMPT), null)
  assertConnected(support.graph, 'support-email template')
  const faq = WORKFLOW_TEMPLATES.find((t) => t.id === 'faq-knowledge')
  assert.ok(faq, 'faq-knowledge template must exist')
  assert.deepStrictEqual(faq.graph.nodes.map((n) => n.type), ['trigger', 'rag', 'llm', 'output'])
})

// ─── Generate handler: all three paths ────────────────────────────────

function compactSupportWorkflow() {
  const workflow = buildSupportWorkflow()
  return {
    workflow: {
      nodes: workflow.nodes.map((n) => ({ id: n.id, type: n.type, config: n.config })),
      edges: workflow.edges.map((e) => [e.source, e.target]),
    },
  }
}

// Job 4 (M3): the AI path now expects a full design — both LLM fixtures
// below wrap their workflow in this design. Role 'researcher' is what
// the first test asserts on the returned persona, and it is also the
// role pruning reads to keep the support shape's rag node whole.
const SUPPORT_DESIGN = {
  name: 'Customer Support Agent',
  role: 'researcher',
  greeting: "Hello! I'm Customer Support Agent, here to help with your questions.",
  tone: 'warm and helpful',
  systemPrompt:
    'You are Customer Support Agent, a researcher. Greet customers warmly, suggest questions, classify each message, look up answers in the knowledge base with citations, and say plainly when information is unavailable.',
  assumptions: [],
}
/** Wrap a compact workflow in a design object, as the model now returns. */
function asDesign(design, workflow) {
  return JSON.stringify({ ...design, workflow })
}

function assertSupportShape(body, label) {
  assert.deepStrictEqual(
    body.workflow.nodes.map((n) => n.id),
    EXPECTED_NODE_IDS,
    `${label}: ${JSON.stringify(body.workflow.nodes.map((n) => n.id))}`,
  )
  assert.deepStrictEqual(body.workflow.nodes.map((n) => n.type), EXPECTED_TYPES, label)
  assertConnected(body.workflow, label)
  const roles = {}
  for (const node of body.workflow.nodes.filter((n) => n.type === 'llm')) {
    roles[node.id] = node.config.role
  }
  assert.deepStrictEqual(roles, { greet: 'greet', suggest: 'suggest', classify: 'classify', answer: 'answer', clarify: undefined }, label)
}

test('support generate AI: model support shape ships as ai with markers, one call, no warning', async () => {
  llmFake.__setText(asDesign(SUPPORT_DESIGN, compactSupportWorkflow().workflow))
  const { res, body } = await postGenerate(SUPPORT_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assertSupportShape(body, 'AI support shape')
  assert.deepStrictEqual(body.fidelity.missing, [])
  assert.deepStrictEqual(body.fidelity.extra, [])
  assert.strictEqual(body.warning, undefined, JSON.stringify(body))
  assert.strictEqual(llmFake.__calls().length, 1, 'a clean AI workflow takes exactly one model call')
  assert.ok(llmFake.__calls()[0].system.includes('SUPPORT RULE'), 'system prompt lacks the support rule')
  assert.ok(llmFake.__calls()[0].system.includes('CATEGORY:'), 'system prompt lacks the classifier format')
  assert.strictEqual(body.persona.role, 'researcher', JSON.stringify(body.persona))
})

test('support generate AI: marker-less workflow is repaired and ships as ai (not practice)', async () => {
  llmFake.__setText(
    asDesign(SUPPORT_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'r', type: 'rag', config: { topK: 3 } },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Answer only from retrieved context.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'r'], ['r', 'l'], ['l', 'o']],
    }),
  )
  const { res, body } = await postGenerate(SUPPORT_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const roles = body.workflow.nodes.filter((n) => n.type === 'llm').map((n) => n.config.role)
  assert.ok(roles.includes('greet'), `greet repaired in: ${roles}`)
  assert.ok(String(body.warning).includes('greet'), `warning must name the repair: ${body.warning}`)
})

test('support generate template: provider failure returns the support shape', async () => {
  llmFake.__setOk(false)
  const { res, body } = await postGenerate(SUPPORT_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assertSupportShape(body, 'template-fallback support shape')
  assert.deepStrictEqual(body.fidelity.missing, [])
  assert.deepStrictEqual(body.fidelity.extra, [])
})

test('support generate mock: mock path returns the support shape', async () => {
  process.env.NEXT_PUBLIC_MOCK_LLM = 'true'
  try {
    const { res, body } = await postGenerate(SUPPORT_PROMPT)
    assert.strictEqual(res.status, 200, JSON.stringify(body))
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assertSupportShape(body, 'mock support shape')
  } finally {
    delete process.env.NEXT_PUBLIC_MOCK_LLM
  }
})

test('support generate: expandCompactWorkflow keeps role markers and route config', async () => {
  const expanded = expandCompactWorkflow(compactSupportWorkflow())
  assert.ok(!('error' in expanded), JSON.stringify(expanded))
  assert.strictEqual(nodeById(expanded.workflow, 'classify').config.role, 'classify')
  assert.strictEqual(nodeById(expanded.workflow, 'c2').config.route, 'A')
  assert.strictEqual(nodeById(expanded.workflow, 'c7').config.route, 'B')
  assert.strictEqual(nodeById(expanded.workflow, 'c8').config.route, 'C')
})

// ─── Executability (real executeWorkflow, classifier replaced by a set
// node — the real classifier is an llm node whose output Lane A parses
// into the same three lines) ───────────────────────────────────────────

async function seedRefundChunk() {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: jwtFake.USER_A_ID,
    documentId: 'doc-1',
    text: 'Refund Policy: refunds are available within 30 days of purchase.',
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
}

function shapeWithSetClassifier(classification) {
  const workflow = buildSupportWorkflow()
  // File scoping: the agent reads only its selected file.
  nodeById(workflow, 'rag').config = { topK: 3, documentIds: ['doc-1'] }
  const classify = nodeById(workflow, 'classify')
  classify.type = 'set'
  classify.name = 'Classify Intent'
  classify.config = { values: { classification } }
  return workflow
}

test('support execute route A: refunds classification routes to rag, answer runs, output produced', async () => {
  await seedRefundChunk()
  const workflow = shapeWithSetClassifier(
    'CATEGORY: refunds\nKB_NEEDED: yes\nQUERY: what is the refund policy',
  )
  const result = await executeWorkflow(workflow, 'what is the refund policy', jwtFake.USER_A_ID)
  const names = result.trace.map((s) => s.name)
  assert.deepStrictEqual(names, [
    'Start', 'Greet', 'Suggest Questions', 'Classify Intent',
    'Route: billing', 'Route: refunds',
    'Retrieve Context', 'Answer', 'Return Answer',
  ])
  assert.ok(result.trace.every((s) => s.ok), `a step failed: ${JSON.stringify(result.trace)}`)
  const billing = result.trace.find((s) => s.name === 'Route: billing')
  const refunds = result.trace.find((s) => s.name === 'Route: refunds')
  assert.ok(billing.summary.includes('false'), `billing must test false: ${billing.summary}`)
  assert.ok(refunds.summary.includes('true'), `refunds must test true: ${refunds.summary}`)
  assert.strictEqual(result.sources.length, 1, JSON.stringify(result.sources))
  assert.ok(result.sources[0].text.includes('Refund Policy'), JSON.stringify(result.sources))
  assert.ok(result.output.length > 0, 'no output produced')
  assert.ok(!names.includes('Clarify Request'), 'route A must not run clarify')
  assert.ok(!names.includes('Route: technical support'), 'route A must stop at the matching condition')
})

test('support execute route D: other/unknown classification runs the clarify branch, no rag', async () => {
  const workflow = shapeWithSetClassifier(
    'CATEGORY: other/unknown\nKB_NEEDED: no\nQUERY: what is the capital of France',
  )
  const result = await executeWorkflow(workflow, 'what is the capital of France', jwtFake.USER_A_ID)
  const names = result.trace.map((s) => s.name)
  assert.deepStrictEqual(names, [
    'Start', 'Greet', 'Suggest Questions', 'Classify Intent',
    'Route: billing', 'Route: refunds', 'Route: free trials',
    'Route: pricing/subscription plans', 'Route: company policies',
    'Route: account/subscription issues', 'Route: general product questions',
    'Route: technical support',
    'Clarify Request', 'Return Answer',
  ])
  assert.ok(result.trace.every((s) => s.ok), `a step failed: ${JSON.stringify(result.trace)}`)
  assert.ok(result.trace.filter((s) => s.type === 'condition').every((s) => s.summary.includes('false')), 'every condition must test false on route D')
  assert.ok(!names.includes('Retrieve Context'), 'route D must not run rag')
  assert.ok(!names.includes('Answer'), 'route D must not run the answer node')
  assert.strictEqual(result.sources.length, 0)
  assert.ok(result.output.length > 0, 'no output produced')
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}
