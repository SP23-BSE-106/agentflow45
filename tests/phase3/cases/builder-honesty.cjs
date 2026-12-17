/**
 * Builder & canvas honesty (audit-fix round, Lane 2).
 *
 * Pins the silent-wrong-behaviour class in the workflow builder:
 * - save/load round-trip fidelity for every core node type (config set
 *   on every field, saved, reloaded, compared), including graph-level
 *   fields, edge labels, positions, versions, legacy types, and a type
 *   this build does not recognise (which must not be rewritten to
 *   "Unknown" by a save);
 * - wiring rules: self-loops, duplicates and wires into a starting
 *   step are refused at draw time with a reason; the Run check's graph
 *   issues match what the executor follows (form-definition exemption,
 *   Yes/No labels, Switch rule outputs, dead error paths);
 * - expression engine: forbidden roots really blocked, Math methods
 *   not callable on data, oversized results refused, syntax validation
 *   for the inspector;
 * - inspector commit refuses a broken expression instead of saving it
 *   to fail at run time; cleared keys do not resurrect on merge;
 * - dead panel fields (settings no executor reads) stay removed;
 * - canonical validation: duplicate edges refused, Switch custom
 *   output names accepted.
 *
 * Browser click-through is NOT_TESTED here (no DOM in node): the React
 * wiring is pinned by source assertions, the logic by the pure
 * helpers the page and canvas actually call.
 *
 * Standalone run (after the phase-3 compile step):
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node tests/phase3/cases/builder-honesty.cjs
 */
'use strict'

require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const { test, assert, run } = require('../harness.cjs')

const { getNodeType, listNodeTypes, CORE_NODE_DESCRIPTIONS } = require('@/lib/nodes')
const { toCanvasType, toPersistedType } = require('@/lib/workflow/kimiEngine')
const {
  canvasFromWorkflow,
  workflowPayloadFromCanvas,
  connectionRefusal,
  builderGraphIssues,
} = require('@/lib/workflow/builderCheck')
const {
  evaluateExpression,
  makeScope,
  validateExpressionSyntax,
  validateTemplateSyntax,
} = require('@/lib/expression/engine')
const {
  commitInspectorConfig,
  inspectorExpressionErrors,
  isInspectorDirty,
  mergeInspectorSave,
} = require('@/components/builder/StepInspector')
const { validateWorkflow, canonicalizeWorkflow } = require('@/lib/workflow/canonical')

const PAGE_SRC = fs.readFileSync(
  path.join(__dirname, '../../../src/app/workflow-builder/page.tsx'),
  'utf8',
)
const CANVAS_SRC = fs.readFileSync(
  path.join(__dirname, '../../../src/components/builder/WorkflowCanvas.tsx'),
  'utf8',
)

const deps = {
  getRegistry: (type) => getNodeType(type) ?? null,
  canvasEntry: (type) => toCanvasType(type),
  toPersisted: toPersistedType,
}

function sampleValue(prop) {
  switch (prop.type) {
    case 'string':
      return prop.name === 'url' ? 'https://example.com/hook' : `value-${prop.name}`
    case 'number':
      return 7
    case 'boolean':
      return prop.default !== true
    case 'options': {
      const options = prop.options ?? []
      const other = options.find((o) => o.value !== prop.default)
      return other ? other.value : prop.default
    }
    case 'json':
      return Array.isArray(prop.default)
        ? [{ field: 'status', operator: '==', value: 'paid', output: 'output0' }]
        : { sample: 'kept', nested: { n: 1 } }
    case 'stringArray':
      return ['one', 'two']
    case 'collection':
      return { key: 'value' }
    default:
      return prop.default
  }
}

test('builder-honesty: every core node type round-trips config, position, version', () => {
  for (const desc of CORE_NODE_DESCRIPTIONS) {
    const config = {}
    for (const prop of desc.properties) config[prop.name] = sampleValue(prop)
    config.onError = 'continueErrorOutput'
    config.maxTries = 3
    const workflow = {
      nodes: [
        {
          id: `n-${desc.name}`,
          name: `My ${desc.displayName}`,
          type: desc.name,
          description: 'keep me',
          version: desc.version,
          position: { x: 123, y: 456 },
          config,
        },
      ],
      edges: [],
      pinData: { 'n-x': [{ json: { pinned: true } }] },
      variables: { region: 'eu' },
      errorWorkflowId: 'agent-err',
    }
    const canvas = canvasFromWorkflow(workflow, deps)
    assert.strictEqual(canvas.nodes[0].data.type, desc.displayName, desc.name)
    assert.strictEqual(canvas.nodes[0].data.nodeType, desc.name, desc.name)
    const payload = workflowPayloadFromCanvas(
      canvas.nodes,
      canvas.edges,
      'Round trip',
      canvas.graphLevel,
      deps,
    )
    assert.deepStrictEqual(payload.nodes, workflow.nodes, `${desc.name} node changed`)
    assert.deepStrictEqual(payload.pinData, workflow.pinData, `${desc.name} pinData dropped`)
    assert.deepStrictEqual(payload.variables, workflow.variables, `${desc.name} variables dropped`)
    assert.strictEqual(payload.errorWorkflowId, 'agent-err', `${desc.name} errorWorkflowId dropped`)
    // And back again: reload of the saved payload is identical.
    const again = canvasFromWorkflow(payload, deps)
    const payload2 = workflowPayloadFromCanvas(again.nodes, again.edges, 'Round trip', again.graphLevel, deps)
    assert.deepStrictEqual(payload2.nodes, workflow.nodes, `${desc.name} second round-trip changed`)
  }
})

test('builder-honesty: legacy types and edge labels round-trip', () => {
  const workflow = {
    nodes: [
      { id: 'a', name: 'Start', type: 'trigger', description: '', position: { x: 0, y: 0 }, config: {} },
      { id: 'b', name: 'AI', type: 'llm', description: '', position: { x: 0, y: 200 }, config: { systemPrompt: 'Be kind', model: 'm1', llmProvider: 'openai', maxTokens: 42, temperature: 0.7 } },
      { id: 'c', name: 'Files', type: 'rag', description: '', position: { x: 0, y: 400 }, config: { documentIds: ['d1', 'd2'], topK: 9 } },
      { id: 'd', name: 'Web', type: 'api', description: '', position: { x: 0, y: 600 }, config: { url: 'https://example.com', method: 'POST', headers: { Accept: 'application/json' }, body: '{}', credentials: { httpBasicAuth: 'cred-1' } } },
      { id: 'e', name: 'Choice', type: 'condition', description: '', position: { x: 0, y: 800 }, config: { expression: 'state == "yes"' } },
      { id: 'f', name: 'Answer', type: 'output', description: '', position: { x: 0, y: 1000 }, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'e', target: 'f', label: 'true' },
      { id: 'e3', source: 'e', target: 'b', label: 'false' },
    ],
  }
  const canvas = canvasFromWorkflow(workflow, deps)
  const payload = workflowPayloadFromCanvas(canvas.nodes, canvas.edges, 'Legacy', canvas.graphLevel, deps)
  assert.deepStrictEqual(
    payload.nodes.map((n) => [n.id, n.type, n.config]),
    workflow.nodes.map((n) => [n.id, n.type, n.config]),
  )
  assert.deepStrictEqual(
    payload.edges.map((e) => [e.id, e.source, e.target, e.label]),
    workflow.edges.map((e) => [e.id, e.source, e.target, e.label]),
  )
  assert.ok(!('pinData' in payload), 'absent graph-level fields must stay absent')
})

test('builder-honesty: an unrecognised type is preserved, not rewritten to Unknown', () => {
  const workflow = {
    nodes: [
      { id: 'x', name: 'Future step', type: 'hologram', description: '', version: 3, position: { x: 1, y: 2 }, config: { glow: true } },
    ],
    edges: [],
  }
  const canvas = canvasFromWorkflow(workflow, deps)
  assert.strictEqual(canvas.nodes[0].data.type, 'Unknown')
  const payload = workflowPayloadFromCanvas(canvas.nodes, canvas.edges, 'Future', canvas.graphLevel, deps)
  assert.strictEqual(payload.nodes[0].type, 'hologram', 'original type must survive a save')
  assert.strictEqual(payload.nodes[0].version, 3)
  assert.deepStrictEqual(payload.nodes[0].config, { glow: true })
})

test('builder-honesty: aliases canonicalise (manual/http) without losing config', () => {
  const workflow = {
    nodes: [
      { id: 'm', name: 'Start', type: 'manual', description: '', position: { x: 0, y: 0 }, config: {} },
      { id: 'h', name: 'Web', type: 'http', description: '', position: { x: 0, y: 9 }, config: { method: 'GET', url: 'https://example.com' } },
    ],
    edges: [{ id: 'e', source: 'm', target: 'h' }],
  }
  const canvas = canvasFromWorkflow(workflow, deps)
  const payload = workflowPayloadFromCanvas(canvas.nodes, canvas.edges, 'Alias', canvas.graphLevel, deps)
  assert.strictEqual(payload.nodes[0].type, 'manualTrigger')
  assert.strictEqual(payload.nodes[1].type, 'httpRequest')
  assert.deepStrictEqual(payload.nodes[1].config, workflow.nodes[1].config)
})

function canvasNode(id, type, label, config, nodeType) {
  return {
    id,
    position: { x: 0, y: 0 },
    data: { type, label: label ?? id, config: config ?? {}, ...(nodeType ? { nodeType } : {}) },
  }
}

test('builder-honesty: invalid connections are refused with a reason', () => {
  const nodes = [
    canvasNode('start', 'Manual Trigger', 'Start', {}, 'manualTrigger'),
    canvasNode('mid', 'Set', 'Set values', {}, 'set'),
    canvasNode('end', 'Output', 'Answer'),
  ]
  const edges = [{ id: 'e1', source: 'start', target: 'mid' }]
  assert.match(connectionRefusal(nodes, edges, 'mid', 'mid'), /itself/)
  assert.match(connectionRefusal(nodes, edges, 'mid', 'start'), /starts the flow/)
  assert.match(connectionRefusal(nodes, edges, 'start', 'mid'), /already connected/)
  assert.match(connectionRefusal(nodes, edges, 'end', 'mid'), /final step/)
  assert.match(connectionRefusal(nodes, edges, 'mid', 'nope'), /no longer exists/)
  assert.strictEqual(connectionRefusal(nodes, edges, 'mid', 'end'), null)
  // A second, labelled branch to the same target is legitimate.
  const labelled = [{ id: 'e1', source: 'mid', target: 'end', label: 'true' }]
  assert.strictEqual(connectionRefusal(nodes, labelled, 'mid', 'end'), null)
})

test('builder-honesty: graph issues match executor truth', () => {
  const nodes = [
    canvasNode('start', 'Manual Trigger', 'Start', {}, 'manualTrigger'),
    canvasNode('form', 'Form Trigger', 'Form', {}, 'formTrigger'),
    canvasNode('choice', 'If', 'Choice', {}, 'if'),
    canvasNode('a', 'Set', 'A', {}, 'set'),
    canvasNode('b', 'Set', 'B', {}, 'set'),
  ]
  const edges = [
    { id: 'e1', source: 'start', target: 'choice' },
    { id: 'e2', source: 'choice', target: 'a' },
    { id: 'e3', source: 'choice', target: 'b', label: 'yes' },
  ]
  const issues = builderGraphIssues(nodes, edges)
  assert.ok(!issues.some((i) => i.includes('Form')), `form definition must be exempt: ${issues}`)
  assert.ok(issues.some((i) => i.includes('Yes or No')), `unlabelled If branch flagged: ${issues}`)
  assert.ok(issues.some((i) => i.includes("'yes'")), `yes label flagged: ${issues}`)

  const labelled = [
    { id: 'e1', source: 'start', target: 'choice' },
    { id: 'e2', source: 'choice', target: 'a', label: 'true' },
    { id: 'e3', source: 'choice', target: 'b', label: 'false' },
    { id: 'e4', source: 'a', target: 'b' },
    { id: 'e5', source: 'b', target: 'a' },
  ]
  const okIssues = builderGraphIssues(nodes, labelled)
  assert.deepStrictEqual(okIssues, [], `clean graph must report nothing: ${okIssues}`)

  const dup = builderGraphIssues(nodes, [...labelled, { id: 'e6', source: 'a', target: 'b' }])
  assert.ok(dup.some((i) => i.includes('duplicate connection')), dup.join('; '))
  const self = builderGraphIssues(nodes, [{ id: 'e9', source: 'a', target: 'a' }])
  assert.ok(self.some((i) => i.includes('connects to itself')), self.join('; '))
  const intoTrigger = builderGraphIssues(nodes, [{ id: 'e9', source: 'a', target: 'start' }])
  assert.ok(intoTrigger.some((i) => i.includes('starts the flow')), intoTrigger.join('; '))
})

test('builder-honesty: switch labels and dead error paths', () => {
  const sw = canvasNode('sw', 'Switch', 'Route', {
    rules: [{ field: 'status', operator: '==', value: 'paid', output: 'paid' }],
  }, 'switch')
  const a = canvasNode('a', 'Set', 'A', {}, 'set')
  const start = canvasNode('start', 'Manual Trigger', 'Start', {}, 'manualTrigger')
  const base = [{ id: 'e0', source: 'start', target: 'sw' }]
  let issues = builderGraphIssues([start, sw, a], [...base, { id: 'e1', source: 'sw', target: 'a' }])
  assert.ok(issues.some((i) => i.includes('no label')), issues.join('; '))
  issues = builderGraphIssues([start, sw, a], [...base, { id: 'e1', source: 'sw', target: 'a', label: 'paid' }])
  assert.deepStrictEqual(issues, [], issues.join('; '))
  issues = builderGraphIssues([start, sw, a], [...base, { id: 'e1', source: 'sw', target: 'a', label: 'shipped' }])
  assert.ok(issues.some((i) => i.includes('never run')), issues.join('; '))

  const plain = canvasNode('p', 'Set', 'Plain', {}, 'set')
  issues = builderGraphIssues([start, plain, a], [
    { id: 'e0', source: 'start', target: 'p' },
    { id: 'e1', source: 'p', target: 'a', label: 'error' },
  ])
  assert.ok(issues.some((i) => i.includes('error connection')), issues.join('; '))
  const armed = canvasNode('p', 'Set', 'Plain', { onError: 'continueErrorOutput' }, 'set')
  issues = builderGraphIssues([start, armed, a], [
    { id: 'e0', source: 'start', target: 'p' },
    { id: 'e1', source: 'p', target: 'a', label: 'error' },
  ])
  assert.deepStrictEqual(issues, [], issues.join('; '))
})

test('builder-honesty: expression forbidden roots and size limits', () => {
  const scope = makeScope({ json: { name: 'Ada', abs: 'field' } })
  for (const expr of ['process.env', '$env.HOME', 'require("fs")', 'globalThis', 'fetch("x")', '$json.constructor', '$json["__proto__"]', 'Math.random()']) {
    const result = evaluateExpression(expr, scope)
    assert.strictEqual(result.ok, false, `${expr} must be refused`)
  }
  // A data field named like a Math method is not callable.
  assert.strictEqual(evaluateExpression('$json.abs(-1)', scope).ok, false)
  assert.strictEqual(evaluateExpression('Math.abs(-1)', scope).value, 1)
  // Oversized results are refused, not allocated.
  assert.strictEqual(evaluateExpression('"x".repeat(1000000)', scope).ok, false)
  assert.strictEqual(evaluateExpression('"x".padStart(1000000)', scope).ok, false)
  assert.strictEqual(evaluateExpression('$json.name.toUpperCase()', scope).value, 'ADA')
  assert.ok(validateExpressionSyntax('$json.score >=') !== null)
  assert.strictEqual(validateExpressionSyntax('$json.score >= 10'), null)
  assert.ok(validateTemplateSyntax('hi {{ process }}') !== null)
  assert.strictEqual(validateTemplateSyntax('hi {{ $json.name }}'), null)
})

test('builder-honesty: inspector refuses broken expressions, allows code', () => {
  const bad = commitInspectorConfig('if', { expression: '$json.score >=' })
  assert.strictEqual(bad.ok, false, JSON.stringify(bad))
  const badTemplate = commitInspectorConfig('set', { values: { x: '{{ process.env }}' } })
  assert.strictEqual(badTemplate.ok, false, JSON.stringify(badTemplate))
  const good = commitInspectorConfig('if', { expression: '{{ $json.score }} >= 10' })
  assert.strictEqual(good.ok, true, JSON.stringify(good))
  const code = commitInspectorConfig('code', { code: 'return [{ json: { a: 1 } }]; // {{ not a template }}' })
  assert.strictEqual(code.ok, true, JSON.stringify(code))
  assert.deepStrictEqual(inspectorExpressionErrors({ expression: '$json.ok == true' }), [])
})

test('builder-honesty: inspector merge/dirty honesty', () => {
  // A cleared key absent from the validated config must not resurrect.
  const merged = mergeInspectorSave({ a: 1, b: 2 }, { a: 1, b: 2 }, { a: 1 })
  assert.deepStrictEqual(merged, { a: 1 })
  // Live movement on an untouched key is kept.
  const kept = mergeInspectorSave({ a: 1 }, { a: 9 }, { a: 1 })
  assert.deepStrictEqual(kept, { a: 9 })
  assert.strictEqual(isInspectorDirty({ a: 1, b: 2 }, { b: 2, a: 1 }), false)
  assert.strictEqual(isInspectorDirty({ a: 1 }, { a: 1, b: undefined }), false)
  assert.strictEqual(isInspectorDirty({ a: 1 }, { a: 2 }), true)
})

test('builder-honesty: dead panel fields stay removed', () => {
  const byName = Object.fromEntries(CORE_NODE_DESCRIPTIONS.map((d) => [d.name, d]))
  const props = (name) => byName[name].properties.map((p) => p.name)
  assert.ok(!props('code').includes('mode'), 'code mode is never read by the executor')
  assert.ok(!props('set').includes('includeOtherFields'))
  for (const dead of ['authentication', 'sendBody', 'bodyContentType', 'timeout']) {
    assert.ok(!props('httpRequest').includes(dead), `http ${dead} is never read`)
  }
  const codeField = byName.code.properties.find((p) => p.name === 'code')
  assert.match(codeField.description, /5 seconds/, 'code panel must state the enforced limit')
  assert.match(codeField.description, /sandbox/)
})

test('builder-honesty: canonical validation duplicates + switch outputs', () => {
  const { definition } = canonicalizeWorkflow({
    name: 'Canon',
    nodes: [
      { id: 's', name: 'Start', type: 'manualTrigger', description: '', config: {} },
      { id: 'w', name: 'Route', type: 'switch', description: '', config: { rules: [{ field: 'status', operator: '==', value: 'paid', output: 'paid' }] } },
      { id: 'a', name: 'A', type: 'set', description: '', config: { values: { x: 1 } } },
    ],
    edges: [
      { id: 'e1', source: 's', target: 'w' },
      { id: 'e2', source: 'w', target: 'a', label: 'paid' },
    ],
  })
  const ok = validateWorkflow(definition)
  assert.strictEqual(ok.ok, true, JSON.stringify(ok))
  const dup = validateWorkflow({
    ...definition,
    edges: [...definition.edges, { id: 'e3', source: 'w', target: 'a', label: 'paid' }],
  })
  assert.strictEqual(dup.ok, false)
  assert.ok(dup.errors.some((e) => e.includes('Duplicate edge')), dup.errors.join('; '))
})

test('builder-honesty: page wiring pins (load failure, autosave, identity, labels)', () => {
  // Load failure blocks saves and is shown, not an empty pretending canvas.
  assert.ok(PAGE_SRC.includes('loadFailedRef'), 'load failure must be tracked')
  assert.ok(PAGE_SRC.includes('if (!res.ok)'), 'agent load must check res.ok')
  assert.ok(PAGE_SRC.includes('graphLevelRef.current = graphLevel'), 'load must stash graph-level fields')
  // Autosave waits instead of dropping, and only claims Saved for the sent graph.
  assert.ok(PAGE_SRC.includes('savingFingerprint'), 'autosave must fingerprint the sent graph')
  assert.ok(!PAGE_SRC.includes('if (saveInFlightRef.current) return;\n      saveInFlightRef.current = true;'),
    'autosave must not drop a save while one is in flight')
  // Greeting + typed rename actually save.
  assert.ok(PAGE_SRC.includes('fields.greeting = persona.greeting'))
  assert.ok(PAGE_SRC.includes('nameEditedRef'))
  // Run check uses the shared graph issues; canvas refuses wiring.
  assert.ok(PAGE_SRC.includes('builderGraphIssues(nodes as never, edges as never)'))
  assert.ok(CANVAS_SRC.includes('connectionRefusal'))
  assert.ok(CANVAS_SRC.includes('isValidConnection'))
  assert.ok(PAGE_SRC.includes('onInvalidConnection'))
  // Edge labels settable for If and Switch, not only legacy Condition.
  assert.ok(PAGE_SRC.includes('sourceKind === "switch"'))
  assert.ok(PAGE_SRC.includes('sourceKind === "if"'))
  // Headers field keeps invalid text on screen with a hint.
  assert.ok(PAGE_SRC.includes('not a valid JSON object yet'))
  // Palette still lists every registry type.
  assert.ok(listNodeTypes().length >= 17)
})

if (require.main === module) {
  run()
}
