/**
 * Agent-identity Lane D — builder Run check false positive on
 * definition-only nodes.
 *
 * Pure-helper tests for src/lib/workflow/builderCheck.ts (no DB, no
 * provider, no browser). The helper is the single place that knows the
 * Run check's unlinked-node rule; the builder page's handleRun and the
 * node badge both call it, so what is proven here is what the page does.
 *
 * What is covered:
 * - D1: a formTrigger sitting alongside a connected legacy flow
 *   (trigger -> llm -> output) is NOT flagged — the sandbox shape that
 *   used to refuse to run with "'Form start' is not connected to
 *   anything".
 * - D2: a genuinely unlinked runnable node (an llm with no edges) is
 *   STILL flagged, with the node itself returned so handleRun can build
 *   the same plain-words message as before.
 * - D3: a graph of only a legacy trigger + a formTrigger (no edges at
 *   all) flags the trigger but never the formTrigger.
 * - D4: the one-node rule is preserved — a lone unlinked node is never
 *   flagged, exactly as the old check behaved.
 * - D5: only formTrigger is definition-only, under both spellings
 *   ('formTrigger' and 'Form Trigger'); every other trigger
 *   (schedule, webhook, manual, errorTrigger, respondToWebhook) and
 *   every processing type still needs its edges.
 * - D6: the node-badge label — a definition-only node reads
 *   "Form definition" whether wired or not; runnable nodes keep
 *   "Connected" / "Unlinked".
 * - D7: several unlinked runnable nodes are all flagged, in canvas order.
 *
 * What is NOT covered here, honestly: clicking Run in a browser, and
 * the badge rendering itself (a React Flow card) — the label the badge
 * renders is the helper's return value, proven in D6, and the page wires
 * it in CustomNodeComponent.
 *
 * Registration (run.cjs — NOT edited by this lane; merge step adds it):
 *   require('./cases/agent-identity-sandbox.cjs')
 * Merge step also extends tests/phase3/tsconfig.json `include` with:
 *   ../../src/lib/workflow/builderCheck.ts
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const {
  isDefinitionOnlyNode,
  findUnlinkedNodes,
  nodeConnectionLabel,
} = require('@/lib/workflow/builderCheck')

// Canvas-shaped nodes, as the builder stores them: the type lives in
// data.type under its display spelling, the label in data.label.
function node(id, type, label) {
  return { id, data: { type, label } }
}

function connectedFlow() {
  return {
    nodes: [
      node('n-trigger', 'Input', 'Start'),
      node('n-llm', 'LLM Node', 'Answer Writer'),
      node('n-output', 'Output', 'Answer'),
      node('n-form', 'Form Trigger', 'Form start'),
    ],
    edges: [
      { id: 'e1', source: 'n-trigger', target: 'n-llm' },
      { id: 'e2', source: 'n-llm', target: 'n-output' },
    ],
  }
}

// ── D1: formTrigger + connected legacy flow passes ───────────────────────

test('D1: formTrigger alongside a connected flow is not flagged', () => {
  const { nodes, edges } = connectedFlow()
  assert.deepStrictEqual(findUnlinkedNodes(nodes, edges), [])
})

// The persisted spelling must behave identically to the canvas one.
test('D1b: persisted formTrigger spelling is not flagged either', () => {
  const { nodes, edges } = connectedFlow()
  nodes[3] = { id: 'n-form', type: 'formTrigger', name: 'Form start' }
  assert.deepStrictEqual(findUnlinkedNodes(nodes, edges), [])
})

// A formTrigger that happens to be wired in is linked, so it is not
// flagged either — the exemption is about the unlinked case, not a ban
// on wiring it.
test('D1c: a wired-in formTrigger is not flagged', () => {
  const { nodes, edges } = connectedFlow()
  edges.push({ id: 'e3', source: 'n-form', target: 'n-llm' })
  assert.deepStrictEqual(findUnlinkedNodes(nodes, edges), [])
})

// ── D2: unlinked runnable node still flagged ─────────────────────────────

test('D2: an unlinked llm is still flagged', () => {
  const { nodes, edges } = connectedFlow()
  const stray = node('n-stray', 'LLM Node', 'Stray Writer')
  nodes.push(stray)
  const unlinked = findUnlinkedNodes(nodes, edges)
  assert.deepStrictEqual(
    unlinked.map((n) => n.id),
    ['n-stray'],
  )
  // handleRun builds the message from the returned node; the label it
  // uses is the node's own label, so the message stays word-for-word
  // what users saw before: "'Stray Writer' is not connected to anything".
  const label = String(unlinked[0].data.label || unlinked[0].id)
  assert.strictEqual(`'${label}' is not connected to anything`, "'Stray Writer' is not connected to anything")
})

// ── D3: trigger + formTrigger only ───────────────────────────────────────

test('D3: trigger + formTrigger graph flags the trigger, never the form', () => {
  const nodes = [
    node('n-trigger', 'Input', 'Start'),
    node('n-form', 'Form Trigger', 'Form start'),
  ]
  const unlinked = findUnlinkedNodes(nodes, [])
  assert.deepStrictEqual(
    unlinked.map((n) => n.id),
    ['n-trigger'],
  )
})

// ── D4: one-node graph never flags ───────────────────────────────────────

test('D4: a lone unlinked node is never flagged', () => {
  assert.deepStrictEqual(findUnlinkedNodes([node('n-only', 'LLM Node', 'Only')], []), [])
  assert.deepStrictEqual(findUnlinkedNodes([node('n-only', 'Form Trigger', 'Form start')], []), [])
  assert.deepStrictEqual(findUnlinkedNodes([], []), [])
})

// ── D5: only formTrigger is definition-only ──────────────────────────────

test('D5: only formTrigger is definition-only, under both spellings', () => {
  for (const spelling of ['formTrigger', 'Form Trigger', 'form_trigger', 'FORM TRIGGER']) {
    assert.ok(isDefinitionOnlyNode(spelling), `${spelling} must be definition-only`)
  }
  const mustNeedEdges = [
    // Other entry triggers: they start the flow, so an unlinked one
    // starts nothing downstream and is genuinely broken.
    'schedule',
    'Schedule Trigger',
    'webhook',
    'Webhook',
    'manual',
    'Manual Trigger',
    'manualTrigger',
    'executeWorkflowTrigger',
    'Execute Workflow Trigger',
    'errorTrigger',
    'Error Trigger',
    // Terminal response node: no incoming edge, no response ever.
    'respondToWebhook',
    'Respond To Webhook',
    // Processing nodes: items only reach them through edges.
    'llm',
    'LLM Node',
    'rag',
    'RAG Node',
    'api',
    'API Node',
    'condition',
    'Condition',
    'output',
    'Output',
    'Input',
    'trigger',
    'set',
    'code',
    'httpRequest',
    'HTTP Request',
  ]
  for (const type of mustNeedEdges) {
    assert.ok(!isDefinitionOnlyNode(type), `${type} must NOT be definition-only`)
  }
  assert.ok(!isDefinitionOnlyNode(''), 'empty type must NOT be definition-only')
  assert.ok(!isDefinitionOnlyNode(undefined), 'missing type must NOT be definition-only')
  assert.ok(!isDefinitionOnlyNode(null), 'null type must NOT be definition-only')
})

// ── D6: badge label ──────────────────────────────────────────────────────

test('D6: badge label is "Form definition" for definition-only nodes', () => {
  assert.strictEqual(nodeConnectionLabel('Form Trigger', false), 'Form definition')
  assert.strictEqual(nodeConnectionLabel('formTrigger', false), 'Form definition')
  assert.strictEqual(nodeConnectionLabel('Form Trigger', true), 'Form definition')
  assert.strictEqual(nodeConnectionLabel('LLM Node', true), 'Connected')
  assert.strictEqual(nodeConnectionLabel('LLM Node', false), 'Unlinked')
  assert.strictEqual(nodeConnectionLabel('Output', false), 'Unlinked')
  assert.strictEqual(nodeConnectionLabel('Schedule Trigger', false), 'Unlinked')
  assert.strictEqual(nodeConnectionLabel('Respond To Webhook', false), 'Unlinked')
})

// ── D7: several unlinked runnable nodes, canvas order ───────────────────

test('D7: every unlinked runnable node is flagged, in canvas order', () => {
  const { nodes, edges } = connectedFlow()
  nodes.push(node('n-a', 'LLM Node', 'First stray'))
  nodes.push(node('n-b', 'RAG Node', 'Second stray'))
  const unlinked = findUnlinkedNodes(nodes, edges)
  assert.deepStrictEqual(
    unlinked.map((n) => n.id),
    ['n-a', 'n-b'],
  )
})

if (require.main === module) {
  const { run } = require('../harness.cjs')
  run()
}
