/**
 * Agent-to-agent generate tests (Job 3 Phase 1, Lane C — A2, A7, I6).
 *
 * Fixed behaviour under test, all through the pure generation rules and
 * `pruneWorkflow` directly — no live LLM call, no live server:
 * - A plain-words prompt asking to consult another agent ("ask the
 *   billing agent about refunds") is detected, names the agent, and
 *   requests an executeWorkflow step in fidelity — so a workflow
 *   without it trips the fidelity retry with the step named.
 * - The model emits the agent's NAME (`config.workflowName`), never an
 *   id; `resolveAskAgentSteps` resolves it to the caller's own agent id
 *   (exact name, case-insensitive name, trailing " agent" stripped).
 *   An unknown name leaves `workflowId` empty — never an invented or
 *   guessed id — and `pruneWorkflow` drops the step with a plain-words
 *   warning naming the agent.
 * - `pruneWorkflow` never strips a resolved executeWorkflow step, for
 *   any role (support and researcher included); it drops one only when
 *   `workflowId` is empty or — when `knownAgentIds` is supplied — not
 *   one of the caller's agents. A pure ask graph
 *   (trigger → executeWorkflow → output) gets no llm inserted: the ask
 *   step's result IS the reply.
 * - The support shape is unchanged when the prompt asks nobody: no
 *   executeWorkflow node, all four role markers intact. A support
 *   prompt that ALSO asks to consult another agent requests the ask
 *   step alongside the support shape.
 * - The "whether" / "if" right after "ask the <name> agent" is the
 *   question to B, not a branch request — it must not request a
 *   condition step. A genuine branch later in the prompt still does.
 *
 * What is NOT covered here, honestly: the DB lookup itself — the
 * generate handler (outside Lane C's file set) loads the caller's own
 * agents and calls `resolveAskAgentSteps`; the exact handler change is
 * in lane-c-notes.md. Run-time enforcement (unknown / not-owned B
 * fails the step honestly, depth cap, self-call refusal) is Lanes A/B.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const {
  GENERATE_SYSTEM_PROMPT,
  isAskAgentPrompt,
  extractAskAgentNames,
  matchAgentByName,
  resolveAskAgentSteps,
  askAgentWarningText,
  askAgentGapText,
  expandCompactWorkflow,
  validateGeneratedWorkflow,
  extractRequestedSteps,
  fidelityCheck,
  isSupportPrompt,
  validateSupportShape,
  buildSupportWorkflow,
} = require('@/lib/workflow/generate')
const { pruneWorkflow, pruneWarningText } = require('@/lib/workflow/pruneWorkflow')

// ─── Graph helpers ────────────────────────────────────────────────────

function graph(nodes, edges) {
  return {
    name: 'G',
    description: '',
    nodes: nodes.map(([id, type, config]) => ({
      id,
      name: type === 'executeWorkflow' ? 'Execute Workflow' : type.charAt(0).toUpperCase() + type.slice(1),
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
}

const ASK_PROMPT = 'ask the billing agent about refunds'
const ASK_WHETHER_PROMPT = 'ask the support agent whether refunds are available'
const AGENTS = [
  { id: 'agent-billing', name: 'Billing' },
  { id: 'agent-support', name: 'Support Agent' },
  { id: 'agent-refunds', name: 'Refunds' },
]

/** trigger → ask (by name) → llm → output, as the model emits it. */
function askGraph(workflowName = 'billing agent', workflowId) {
  const config = {}
  if (workflowName !== undefined) config.workflowName = workflowName
  if (workflowId !== undefined) config.workflowId = workflowId
  return graph(
    [
      ['t', 'trigger'],
      ['a', 'executeWorkflow', config],
      ['l', 'llm', { systemPrompt: 'Use the billing answer to reply.' }],
      ['o', 'output'],
    ],
    [['t', 'a'], ['a', 'l'], ['l', 'o']],
  )
}

// ─── Detection ────────────────────────────────────────────────────────

test('a2a-generate: "ask the billing agent about refunds" names the billing agent', async () => {
  assert.strictEqual(isAskAgentPrompt(ASK_PROMPT), true)
  assert.deepStrictEqual(extractAskAgentNames(ASK_PROMPT), ['billing'])
})

test('a2a-generate: "ask the support agent whether…" names the support agent', async () => {
  assert.strictEqual(isAskAgentPrompt(ASK_WHETHER_PROMPT), true)
  assert.deepStrictEqual(extractAskAgentNames(ASK_WHETHER_PROMPT), ['support'])
})

test('a2a-generate: check-with and consult phrasings name the agent too', async () => {
  assert.deepStrictEqual(extractAskAgentNames('check with the refunds agent about my trial'), ['refunds'])
  assert.deepStrictEqual(extractAskAgentNames('consult the billing agent before replying'), ['billing'])
  assert.deepStrictEqual(extractAskAgentNames('ask the customer billing agent about pricing'), ['customer billing'])
})

test('a2a-generate: asking the user, or an unnamed agent, is not an ask-agent prompt', async () => {
  assert.strictEqual(isAskAgentPrompt('Ask the user to clarify their question.'), false)
  assert.strictEqual(isAskAgentPrompt('ask an agent about refunds'), false)
  assert.strictEqual(isAskAgentPrompt('answer questions from my uploaded documents about our refund policy'), false)
  assert.strictEqual(isAskAgentPrompt('Build an AI Customer Support Agent that classifies support requests'), false)
  assert.deepStrictEqual(extractAskAgentNames('Ask the user to clarify their question.'), [])
})

test('a2a-generate: asking the support agent is a consultation, not a support build', async () => {
  assert.strictEqual(isSupportPrompt(ASK_WHETHER_PROMPT), false)
  assert.strictEqual(isSupportPrompt('ask the billing agent and the support agent about refunds'), false)
  assert.strictEqual(
    isSupportPrompt(
      'Build a customer support agent that answers questions from the knowledge base and asks the billing agent about refunds',
    ),
    true,
    'a build prompt keeps its support word outside the stripped ask phrase',
  )
  assert.deepStrictEqual(
    extractAskAgentNames('ask the billing agent and the refunds agent about this'),
    ['billing', 'refunds'],
  )
  assert.deepStrictEqual(
    extractAskAgentNames('the billing agent and the refunds agent work together'),
    [],
    'naming agents without asking to consult them names nobody',
  )
})

// ─── System prompt ────────────────────────────────────────────────────

// ─── System prompt ────────────────────────────────────────────────────

test('a2a-generate: system prompt teaches the ask step by name, never by id', async () => {
  assert.ok(GENERATE_SYSTEM_PROMPT.includes('executeWorkflow'), 'prompt must name the executeWorkflow type')
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('config.workflowName'),
    'prompt must tell the model to emit the agent name in workflowName',
  )
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('never invent an id'),
    'prompt must forbid inventing an id (invented-URL guard analogy)',
  )
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('ASK-AGENT RULE'),
    'prompt must carry the ask-agent rule',
  )
  assert.ok(
    GENERATE_SYSTEM_PROMPT.includes('unless the user also asks to consult another agent'),
    'support rule must allow the ask step when the prompt asks for it',
  )
})

// ─── Expansion ────────────────────────────────────────────────────────

test('a2a-generate: compact AI output with an executeWorkflow node expands', async () => {
  const parsed = JSON.parse(
    JSON.stringify({
      workflow: {
        nodes: [
          { id: 't', type: 'trigger' },
          { id: 'a', type: 'executeWorkflow', config: { workflowName: 'billing agent' } },
          { id: 'o', type: 'output' },
        ],
        edges: [['t', 'a'], ['a', 'o']],
      },
    }),
  )
  const expanded = expandCompactWorkflow(parsed)
  assert.ok(!('error' in expanded), `expansion must accept executeWorkflow: ${JSON.stringify(expanded)}`)
  const ask = expanded.workflow.nodes.find((n) => n.type === 'executeWorkflow')
  assert.ok(ask, 'expanded workflow must carry the ask step')
  assert.strictEqual(ask.config.workflowName, 'billing agent')
  assert.strictEqual(ask.name, 'Ask another agent')
})

test('a2a-generate: expansion still rejects an unknown node type', async () => {
  const expanded = expandCompactWorkflow({
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'x', type: 'teleport' },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'x'], ['x', 'o']],
    },
  })
  assert.ok('error' in expanded, 'unknown types must still be rejected')
})

// ─── Name → id resolution ─────────────────────────────────────────────

test('a2a-generate: resolve "billing agent" to the Billing agent id', async () => {
  const { workflow, resolved, unresolved } = resolveAskAgentSteps(askGraph('billing agent'), AGENTS, ASK_PROMPT)
  assert.deepStrictEqual(unresolved, [])
  assert.strictEqual(resolved.length, 1)
  assert.strictEqual(resolved[0].agentId, 'agent-billing')
  assert.strictEqual(resolved[0].agentName, 'Billing')
  const ask = workflow.nodes.find((n) => n.type === 'executeWorkflow')
  assert.strictEqual(ask.config.workflowId, 'agent-billing')
  assert.ok(!('workflowName' in ask.config), 'resolved node carries the id only — the name is not kept')
})

test('a2a-generate: matching is case-insensitive and strips a trailing " agent"', async () => {
  assert.strictEqual(matchAgentByName('BILLING AGENT', AGENTS).id, 'agent-billing')
  assert.strictEqual(matchAgentByName('billing', AGENTS).id, 'agent-billing')
  assert.strictEqual(matchAgentByName('Billing', AGENTS).id, 'agent-billing')
  assert.strictEqual(matchAgentByName('support agent', AGENTS).id, 'agent-support')
  assert.strictEqual(matchAgentByName('support', AGENTS).id, 'agent-support')
  assert.strictEqual(matchAgentByName('Refunds', AGENTS).id, 'agent-refunds')
  assert.strictEqual(matchAgentByName('unknown agent', AGENTS), null)
  assert.strictEqual(matchAgentByName('', AGENTS), null)
})

test('a2a-generate: a name written into workflowId resolves the same way', async () => {
  const { workflow, resolved } = resolveAskAgentSteps(askGraph(undefined, 'billing'), AGENTS, ASK_PROMPT)
  assert.strictEqual(resolved.length, 1)
  assert.strictEqual(workflow.nodes.find((n) => n.type === 'executeWorkflow').config.workflowId, 'agent-billing')
})

test('a2a-generate: an already-owned id is kept as-is', async () => {
  const { workflow, resolved, unresolved } = resolveAskAgentSteps(askGraph(undefined, 'agent-billing'), AGENTS, ASK_PROMPT)
  assert.deepStrictEqual(unresolved, [])
  assert.strictEqual(resolved[0].agentId, 'agent-billing')
  assert.strictEqual(workflow.nodes.find((n) => n.type === 'executeWorkflow').config.workflowId, 'agent-billing')
})

test('a2a-generate: an unknown agent is unresolved — never an invented id', async () => {
  const { workflow, resolved, unresolved } = resolveAskAgentSteps(
    askGraph('mystery agent'),
    AGENTS,
    'ask the mystery agent about refunds',
  )
  assert.deepStrictEqual(resolved, [])
  assert.strictEqual(unresolved.length, 1)
  assert.strictEqual(unresolved[0].name, 'mystery agent')
  const ask = workflow.nodes.find((n) => n.type === 'executeWorkflow')
  assert.strictEqual(ask.config.workflowId, '', 'unresolved step must have an empty workflowId, never a guess')
  assert.strictEqual(ask.config.workflowName, 'mystery agent', 'the name is kept so prune can name it in the warning')
  const warning = askAgentWarningText(unresolved)
  assert.ok(warning.includes('mystery agent'), `warning must name the missing agent: ${warning}`)
  assert.ok(warning.includes('Left out'), `warning must say the step was left out: ${warning}`)
  assert.strictEqual(askAgentWarningText([]), '', 'no unresolved steps means no warning')
})

test('a2a-generate: a bare ask node resolves from a single-name prompt, never from two names', async () => {
  const bare = () =>
    graph(
      [
        ['t', 'trigger'],
        ['a', 'executeWorkflow', {}],
        ['o', 'output'],
      ],
      [['t', 'a'], ['a', 'o']],
    )
  const single = resolveAskAgentSteps(bare(), AGENTS, ASK_PROMPT)
  assert.strictEqual(single.resolved.length, 1)
  assert.strictEqual(single.workflow.nodes.find((n) => n.type === 'executeWorkflow').config.workflowId, 'agent-billing')
  const two = resolveAskAgentSteps(
    bare(),
    AGENTS,
    'ask the billing agent and the refunds agent about this',
  )
  assert.deepStrictEqual(two.resolved, [], 'two named agents and a nameless node must not guess either one')
  assert.strictEqual(two.unresolved.length, 1)
  assert.strictEqual(two.unresolved[0].name, '', 'an unnamed node reports an empty name')
})

// ─── Prune: keep / drop ───────────────────────────────────────────────

test('a2a-generate: prune keeps a resolved ask step (known ids supplied)', async () => {
  const { workflow } = resolveAskAgentSteps(askGraph('billing agent'), AGENTS, ASK_PROMPT)
  const result = pruneWorkflow(workflow, {
    prompt: ASK_PROMPT,
    role: 'custom',
    documentIds: [],
    knownAgentIds: AGENTS.map((a) => a.id),
  })
  assert.deepStrictEqual(result.pruned, [], `a user-asked ask step must never be pruned: ${JSON.stringify(result.pruned)}`)
  assert.deepStrictEqual(nodeTypes(result.workflow), ['trigger', 'executeWorkflow', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(result.workflow), [['t', 'a'], ['a', 'l'], ['l', 'o']])
  assertConnected(result.workflow, 'resolved ask')
})

test('a2a-generate: prune keeps a resolved ask step without known ids, and for support/researcher roles', async () => {
  for (const role of ['custom', 'researcher', 'support']) {
    const { workflow } = resolveAskAgentSteps(askGraph('billing agent'), AGENTS, ASK_PROMPT)
    const result = pruneWorkflow(workflow, { prompt: ASK_PROMPT, role, documentIds: [] })
    assert.ok(
      result.workflow.nodes.some((n) => n.type === 'executeWorkflow'),
      `${role} must keep the resolved ask step`,
    )
    assert.deepStrictEqual(result.pruned, [], `${role} must prune nothing`)
  }
  // A support prompt keeps the ask step too — the A7 analogy holds for the support shape.
  const supportAsk = graph(
    [
      ['t', 'trigger'],
      ['a', 'executeWorkflow', { workflowId: 'agent-billing' }],
      ['l', 'llm', { role: 'answer', systemPrompt: 'Answer from retrieved context only.' }],
      ['o', 'output'],
    ],
    [['t', 'a'], ['a', 'l'], ['l', 'o']],
  )
  const kept = pruneWorkflow(supportAsk, {
    prompt: 'Build a customer support agent that answers questions from the knowledge base and asks the billing agent about refunds',
    role: 'custom',
    documentIds: [],
    knownAgentIds: ['agent-billing'],
  })
  assert.ok(kept.workflow.nodes.some((n) => n.type === 'executeWorkflow'), 'support prompt must keep the ask step')
})

test('a2a-generate: prune drops an unresolvable ask step and names the agent', async () => {
  const { workflow } = resolveAskAgentSteps(askGraph('mystery agent'), AGENTS, 'ask the mystery agent about refunds')
  const result = pruneWorkflow(workflow, {
    prompt: 'ask the mystery agent about refunds',
    role: 'custom',
    documentIds: [],
    knownAgentIds: AGENTS.map((a) => a.id),
  })
  assert.deepStrictEqual(nodeTypes(result.workflow), ['trigger', 'llm', 'output'])
  assert.deepStrictEqual(edgePairs(result.workflow), [['t', 'l'], ['l', 'o']])
  assert.strictEqual(result.pruned.length, 1)
  assert.strictEqual(result.pruned[0].type, 'executeWorkflow')
  assert.ok(result.pruned[0].reason.includes('mystery agent'), `drop reason must name the agent: ${result.pruned[0].reason}`)
  const warning = pruneWarningText(result.pruned, result.addedLlm)
  assert.ok(warning.includes('mystery agent'), `prune warning must name the agent: ${warning}`)
  assertConnected(result.workflow, 'dropped ask')
})

test('a2a-generate: prune drops an ask step pointing outside the caller’s agents', async () => {
  const result = pruneWorkflow(askGraph(undefined, 'agent-someone-elses'), {
    prompt: ASK_PROMPT,
    role: 'custom',
    documentIds: [],
    knownAgentIds: AGENTS.map((a) => a.id),
  })
  assert.ok(!result.workflow.nodes.some((n) => n.type === 'executeWorkflow'), 'a foreign id must not survive prune')
  assert.strictEqual(result.pruned.length, 1)
  assert.ok(result.pruned[0].reason.includes('not one of your agents'), `reason must say so: ${result.pruned[0].reason}`)
})

test('a2a-generate: prune drops an ask step with no agent at all', async () => {
  const result = pruneWorkflow(
    graph(
      [
        ['t', 'trigger'],
        ['a', 'executeWorkflow', {}],
        ['l', 'llm', { systemPrompt: 'Answer.' }],
        ['o', 'output'],
      ],
      [['t', 'a'], ['a', 'l'], ['l', 'o']],
    ),
    { prompt: ASK_PROMPT, role: 'custom', documentIds: [] },
  )
  assert.ok(!result.workflow.nodes.some((n) => n.type === 'executeWorkflow'))
  assert.strictEqual(result.pruned[0].reason, 'no agent chosen for the ask step')
})

test('a2a-generate: a pure ask graph gets no llm inserted', async () => {
  const pure = graph(
    [
      ['t', 'trigger'],
      ['a', 'executeWorkflow', { workflowId: 'agent-billing' }],
      ['o', 'output'],
    ],
    [['t', 'a'], ['a', 'o']],
  )
  const result = pruneWorkflow(pure, { prompt: ASK_PROMPT, role: 'custom', documentIds: [] })
  assert.strictEqual(result.addedLlm, false, 'the ask step IS the reply step — no llm is inserted')
  assert.deepStrictEqual(nodeTypes(result.workflow), ['trigger', 'executeWorkflow', 'output'])
  assert.deepStrictEqual(edgePairs(result.workflow), [['t', 'a'], ['a', 'o']])
  assertConnected(result.workflow, 'pure ask')
})

// ─── Fidelity ─────────────────────────────────────────────────────────

test('a2a-generate: fidelity requests the ask step, and counts it present', async () => {
  assert.deepStrictEqual(extractRequestedSteps(ASK_PROMPT), ['trigger', 'executeWorkflow', 'output'])
  const pureAsk = graph(
    [
      ['t', 'trigger'],
      ['a', 'executeWorkflow', { workflowName: 'billing agent' }],
      ['o', 'output'],
    ],
    [['t', 'a'], ['a', 'o']],
  )
  const withAsk = fidelityCheck(ASK_PROMPT, pureAsk)
  assert.deepStrictEqual(withAsk.missing, [])
  assert.deepStrictEqual(withAsk.extra, [])
  const withoutAsk = fidelityCheck(
    ASK_PROMPT,
    graph(
      [
        ['t', 'trigger'],
        ['l', 'llm', { systemPrompt: 'Answer about refunds.' }],
        ['o', 'output'],
      ],
      [['t', 'l'], ['l', 'o']],
    ),
  )
  assert.deepStrictEqual(withoutAsk.missing, ['executeWorkflow'], 'a workflow without the ask step must miss it')
  // An llm node after the ask step is genuinely extra per the keyword
  // map (the prompt asks B, not for a reply step of A's own) — the
  // pure ask graph is the shape with zero violations, so the fidelity
  // retry prefers it. Documented, not hidden.
  const withLlm = fidelityCheck(ASK_PROMPT, askGraph('billing agent'))
  assert.deepStrictEqual(withLlm.missing, [])
  assert.deepStrictEqual(withLlm.extra, ['llm'])
})

test('a2a-generate: "whether" after "ask the agent" is the question, not a branch', async () => {
  assert.deepStrictEqual(extractRequestedSteps(ASK_WHETHER_PROMPT), ['trigger', 'executeWorkflow', 'output'])
  const genuineBranch = extractRequestedSteps(
    'ask the billing agent whether refunds are available, and if the answer is yes, send an email',
  )
  assert.ok(genuineBranch.includes('condition'), `a later "if" still requests a branch: ${genuineBranch}`)
  assert.ok(genuineBranch.includes('api'), `a later "send an email" still requests an api step: ${genuineBranch}`)
  assert.ok(genuineBranch.includes('llm'), `a later "answer" still requests an llm step: ${genuineBranch}`)
  assert.ok(genuineBranch.includes('executeWorkflow'), 'the ask step is still requested')
})

test('a2a-generate: fidelity for a non-ask prompt is unchanged', async () => {
  assert.deepStrictEqual(
    extractRequestedSteps('Answer questions from my uploaded documents about our refund policy.'),
    ['trigger', 'llm', 'rag', 'output'],
  )
})

// ─── Support shape unchanged ──────────────────────────────────────────

test('a2a-generate: support shape without an ask stays unchanged', async () => {
  const supportPrompt = 'Build a customer support agent that answers questions from the knowledge base'
  assert.strictEqual(isSupportPrompt(supportPrompt), true)
  assert.strictEqual(isAskAgentPrompt(supportPrompt), false)
  const shape = buildSupportWorkflow()
  assert.ok(!shape.nodes.some((n) => n.type === 'executeWorkflow'), 'support shape must add no ask step unasked')
  assert.strictEqual(validateSupportShape(shape), null)
  const result = pruneWorkflow(shape, { prompt: supportPrompt, role: 'custom', documentIds: [] })
  assert.strictEqual(result.workflow.nodes.length, shape.nodes.length, 'prune must keep the whole support shape')
  assert.deepStrictEqual(nodeTypes(result.workflow), nodeTypes(shape))
  assert.strictEqual(result.pruned.length, 0)
  assert.strictEqual(result.addedLlm, false)
})

test('a2a-generate: a support prompt that also asks consults the other agent', async () => {
  const prompt =
    'Build a customer support agent that answers questions from the knowledge base and asks the billing agent about refunds'
  assert.strictEqual(isSupportPrompt(prompt), true)
  assert.strictEqual(isAskAgentPrompt(prompt), true)
  const requested = extractRequestedSteps(prompt)
  assert.ok(requested.includes('executeWorkflow'), `support+ask must request the ask step: ${requested}`)
  assert.ok(requested.includes('llm'), 'support steps are still requested')
  assert.ok(requested.includes('condition'), 'support steps are still requested')
  assert.ok(requested.includes('rag'), 'support steps are still requested')
})

// ─── Validation + fallback gap ────────────────────────────────────────

test('a2a-generate: validation accepts a pre-resolution ask graph', async () => {
  const error = validateGeneratedWorkflow(askGraph('billing agent'), ASK_PROMPT)
  assert.strictEqual(error, null, `pre-resolution ask graph must validate: ${error}`)
  const pure = graph(
    [
      ['t', 'trigger'],
      ['a', 'executeWorkflow', { workflowName: 'billing agent' }],
      ['o', 'output'],
    ],
    [['t', 'a'], ['a', 'o']],
  )
  assert.strictEqual(validateGeneratedWorkflow(pure, ASK_PROMPT), null)
})

test('a2a-generate: gap warning when a fallback workflow has no ask step at all', async () => {
  const plain = graph(
    [
      ['t', 'trigger'],
      ['l', 'llm', { systemPrompt: 'Answer about refunds.' }],
      ['o', 'output'],
    ],
    [['t', 'l'], ['l', 'o']],
  )
  const gap = askAgentGapText(ASK_PROMPT, plain)
  assert.ok(gap.includes('billing'), `gap warning must name the agent: ${gap}`)
  assert.ok(gap.includes('no ask step'), `gap warning must say the step is missing: ${gap}`)
  assert.strictEqual(askAgentGapText('Answer questions from documents.', plain), '', 'non-ask prompt has no gap')
  assert.strictEqual(askAgentGapText(ASK_PROMPT, askGraph('billing agent')), '', 'a workflow with the step has no gap')
})

// ─── End-to-end through the pure pipeline (as the handler will run it) ─

test('a2a-generate: expand → resolve → prune ships the ask step with the id', async () => {
  const expanded = expandCompactWorkflow({
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'a', type: 'executeWorkflow', config: { workflowName: 'billing agent' } },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Use the billing answer.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'a'], ['a', 'l'], ['l', 'o']],
    },
  })
  assert.ok(!('error' in expanded))
  assert.strictEqual(validateGeneratedWorkflow(expanded.workflow, ASK_PROMPT), null)
  const { resolved, unresolved } = resolveAskAgentSteps(expanded.workflow, AGENTS, ASK_PROMPT)
  assert.deepStrictEqual(unresolved, [])
  assert.strictEqual(resolved[0].agentId, 'agent-billing')
  const pruned = pruneWorkflow(expanded.workflow, {
    prompt: ASK_PROMPT,
    role: 'custom',
    documentIds: [],
    knownAgentIds: AGENTS.map((a) => a.id),
  })
  assert.deepStrictEqual(pruned.pruned, [])
  const ask = pruned.workflow.nodes.find((n) => n.type === 'executeWorkflow')
  assert.strictEqual(ask.config.workflowId, 'agent-billing')
  assertConnected(pruned.workflow, 'shipped ask')
})

test('a2a-generate: expand → resolve → prune drops the unknown-agent step with a warning', async () => {
  const expanded = expandCompactWorkflow({
    workflow: {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'a', type: 'executeWorkflow', config: { workflowName: 'mystery agent' } },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Answer about refunds.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'a'], ['a', 'l'], ['l', 'o']],
    },
  })
  assert.ok(!('error' in expanded))
  const { unresolved } = resolveAskAgentSteps(expanded.workflow, AGENTS, 'ask the mystery agent about refunds')
  assert.strictEqual(unresolved.length, 1)
  const pruned = pruneWorkflow(expanded.workflow, {
    prompt: 'ask the mystery agent about refunds',
    role: 'custom',
    documentIds: [],
    knownAgentIds: AGENTS.map((a) => a.id),
  })
  assert.ok(!pruned.workflow.nodes.some((n) => n.type === 'executeWorkflow'))
  const warning = pruneWarningText(pruned.pruned, pruned.addedLlm)
  assert.ok(warning.includes('mystery agent'), `warning must name the missing agent: ${warning}`)
  assertConnected(pruned.workflow, 'dropped unknown ask')
})
