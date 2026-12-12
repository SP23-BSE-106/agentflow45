/**
 * Registry + core node description cases (Lane E).
 *
 * Runs under tests/automation/run.cjs (npm run test:automation): the require hook
 * maps '@/...' to the compiled tree, and the shared harness runs every
 * case file in cases/ under one count.
 */
'use strict'

// Runs under tests/automation/run.cjs (npm run test:automation). The require hook maps
// '@/...' to the compiled tree, so these are the real modules.
const { test, assert } = require('../harness.cjs')
const { registerNodeType, getNodeType, defaultVersion, listNodeTypes } = require('@/lib/nodes/registry')
// Importing the aggregate registers all 117 descriptions: 17 core +
// 100 integrations (MERGE-2, AF-011/012: Gmail, Google Sheets,
// Google Drive, Slack; AF-021: 8 Tier-1 + 88 Tier-2).
require('@/lib/nodes/index')
// Populates the integrations registry so the integration expectations
// below can be derived from the live catalog (same pattern as the
// phase3 catalog test) instead of hardcoding 96 more names.
require('@/lib/integrations')
const { listIntegrations } = require('@/lib/integrations/registry')

// The 17 core + 4 shipped integration descriptions, checked exactly.
// The other 96 integrations are checked against the live registry
// below, so the palette can only grow deliberately.
const CORE_AND_SHIPPED_COUNT = 21
const TOTAL_NODE_TYPES = 117 // 17 core + 100 integrations (AF-021)

const EXPECTED = [
  { name: 'webhook', displayName: 'Webhook', group: ['trigger'] },
  { name: 'schedule', displayName: 'Schedule Trigger', group: ['trigger', 'schedule'] },
  { name: 'manualTrigger', displayName: 'Manual Trigger', group: ['trigger'] },
  { name: 'errorTrigger', displayName: 'Error Trigger', group: ['trigger'] },
  { name: 'formTrigger', displayName: 'Form Trigger', group: ['trigger'] },
  { name: 'executeWorkflowTrigger', displayName: 'Execute Workflow Trigger', group: ['trigger'] },
  { name: 'code', displayName: 'Code', group: ['transform'] },
  { name: 'set', displayName: 'Set', group: ['transform'] },
  { name: 'httpRequest', displayName: 'HTTP Request', group: ['output'] },
  { name: 'if', displayName: 'If', group: ['transform'] },
  { name: 'switch', displayName: 'Switch', group: ['transform'] },
  { name: 'merge', displayName: 'Merge', group: ['transform'] },
  { name: 'splitInBatches', displayName: 'Split In Batches', group: ['transform'] },
  { name: 'wait', displayName: 'Wait', group: ['organisation'] },
  { name: 'respondToWebhook', displayName: 'Respond To Webhook', group: ['output'] },
  { name: 'executeWorkflow', displayName: 'Execute Workflow', group: ['transform'] },
  // Multi-agent team node (merge region B): ask a teammate mid-run.
  { name: 'ask', displayName: 'Ask a Teammate', group: ['team'] },
  // Integration nodes (MERGE-2, AF-011/012): one description each,
  // registered by registerIntegrationNodeTypes() in the aggregate.
  { name: 'gmail', displayName: 'Gmail', group: ['output'] },
  { name: 'googleSheets', displayName: 'Google Sheets', group: ['output'] },
  { name: 'googleDrive', displayName: 'Google Drive', group: ['output'] },
  { name: 'slack', displayName: 'Slack', group: ['output'] },
]

test('all 117 node types are registered (17 core + 100 integrations)', () => {
  const all = listNodeTypes()
  assert.strictEqual(all.length, TOTAL_NODE_TYPES, `expected ${TOTAL_NODE_TYPES} types, got ${all.length}: ${all.map((d) => d.name).join(', ')}`)
  assert.strictEqual(all.length, CORE_AND_SHIPPED_COUNT + listIntegrations().length - 4, '17 core + 4 shipped + 96 derived = 117')
  for (const expected of EXPECTED) {
    const desc = getNodeType(expected.name)
    assert.ok(desc, `${expected.name} is registered`)
    assert.strictEqual(desc.displayName, expected.displayName)
    assert.deepStrictEqual(desc.group, expected.group)
  }
  // Every adapter in the live catalog has a node description with the
  // adapter's display name, in the output group, with its operations.
  for (const adapter of listIntegrations()) {
    const desc = getNodeType(adapter.id)
    assert.ok(desc, `${adapter.id} is registered`)
    assert.strictEqual(desc.displayName, adapter.displayName, `${adapter.id}: displayName matches the adapter`)
    assert.deepStrictEqual(desc.group, ['output'], `${adapter.id}: integration nodes live in the output group`)
    assert.ok(Array.isArray(desc.properties) && desc.properties.length > 0, `${adapter.id}: has properties`)
  }
})

test('getNodeType returns undefined for unknown names and versions', () => {
  assert.strictEqual(getNodeType('doesNotExist'), undefined)
  assert.strictEqual(getNodeType('webhook', 999), undefined)
  assert.strictEqual(getNodeType('webhook', 1)?.name, 'webhook')
  assert.strictEqual(getNodeType('webhook'), getNodeType('webhook', 1))
})

test("'http' is an alias of canonical 'httpRequest', not a second palette entry (H6)", () => {
  // Saved workflows carry 'http' (old union name); the builder emits
  // 'httpRequest'. Both spellings must resolve to the same description, so
  // runWorkflow routes an 'http' graph to the item executor.
  const alias = getNodeType('http')
  const canonical = getNodeType('httpRequest')
  assert.ok(alias, "'http' resolves")
  assert.strictEqual(alias, canonical, 'alias resolves to the canonical description')
  assert.strictEqual(alias.name, 'httpRequest')
  assert.strictEqual(defaultVersion('http'), 1, 'alias has a default version')
  assert.strictEqual(getNodeType('http', 1), canonical)
  // The alias must not appear as a 118th palette entry.
  const all = listNodeTypes()
  assert.strictEqual(all.length, TOTAL_NODE_TYPES, `still ${TOTAL_NODE_TYPES} types, got ${all.length}`)
  assert.ok(!all.some((d) => d.name === 'http'), "no 'http' palette entry")
})

test('defaultVersion is 1 for every core node and throws for unknown names', () => {
  for (const expected of EXPECTED) {
    assert.strictEqual(defaultVersion(expected.name), 1, expected.name)
  }
  assert.throws(() => defaultVersion('doesNotExist'), /no node type named/)
})

test('listNodeTypes filters by group', () => {
  const byNames = (group) => listNodeTypes(group).map((d) => d.name).sort()
  assert.deepStrictEqual(byNames('trigger'), ['errorTrigger', 'executeWorkflowTrigger', 'formTrigger', 'manualTrigger', 'schedule', 'webhook'])
  assert.deepStrictEqual(byNames('transform'), ['code', 'executeWorkflow', 'if', 'merge', 'set', 'splitInBatches', 'switch'])
  // Every integration node lives in the output group (AF-021), so the
  // output list is the two core output nodes plus all 100 adapters.
  const expectedOutput = ['httpRequest', 'respondToWebhook', ...listIntegrations().map((a) => a.id)].sort()
  assert.deepStrictEqual(byNames('output'), expectedOutput)
  assert.deepStrictEqual(byNames('organisation'), ['wait'])
  assert.deepStrictEqual(byNames('schedule'), ['schedule'])
  assert.deepStrictEqual(byNames('no-such-group'), [])
})

test('every description has the required keys and sane versions', () => {
  for (const desc of listNodeTypes()) {
    assert.strictEqual(typeof desc.name, 'string')
    assert.ok(desc.name.trim(), 'name is non-empty')
    assert.strictEqual(typeof desc.displayName, 'string')
    assert.ok(desc.displayName.trim(), 'displayName is non-empty')
    assert.ok(Array.isArray(desc.group) && desc.group.length > 0, `${desc.name}: group is non-empty`)
    assert.ok(Number.isInteger(desc.version) && desc.version >= 1, `${desc.name}: version is an integer >= 1`)
    assert.ok(Array.isArray(desc.inputs), `${desc.name}: inputs is an array`)
    assert.ok(Array.isArray(desc.outputs) && desc.outputs.length > 0, `${desc.name}: at least one output`)
    assert.ok(Array.isArray(desc.properties), `${desc.name}: properties is an array`)
    assert.ok(desc.defaults && typeof desc.defaults === 'object', `${desc.name}: defaults is an object`)
    assert.strictEqual(desc.defaults.name, desc.displayName, `${desc.name}: defaults.name matches displayName`)
  }
})

test('every property has a name, displayName, type, and a default of the right shape', () => {
  for (const desc of listNodeTypes()) {
    for (const prop of desc.properties) {
      assert.strictEqual(typeof prop.name, 'string')
      assert.ok(prop.name.trim(), `${desc.name}: property name is non-empty`)
      assert.strictEqual(typeof prop.displayName, 'string')
      assert.ok(prop.displayName.trim(), `${desc.name}.${prop.name}: displayName is non-empty`)
      assert.ok(
        ['string', 'number', 'boolean', 'options', 'stringArray', 'collection', 'credentials', 'json'].includes(prop.type),
        `${desc.name}.${prop.name}: unknown type '${prop.type}'`,
      )
      assert.ok('default' in prop, `${desc.name}.${prop.name}: needs a default`)
      if (prop.type === 'string') assert.strictEqual(typeof prop.default, 'string', `${desc.name}.${prop.name}: default is a string`)
      if (prop.type === 'number') assert.strictEqual(typeof prop.default, 'number', `${desc.name}.${prop.name}: default is a number`)
      if (prop.type === 'boolean') assert.strictEqual(typeof prop.default, 'boolean', `${desc.name}.${prop.name}: default is a boolean`)
      if (prop.type === 'options') {
        assert.ok(Array.isArray(prop.options) && prop.options.length > 0, `${desc.name}.${prop.name}: options is non-empty`)
        assert.ok(
          prop.options.some((o) => o.value === prop.default),
          `${desc.name}.${prop.name}: default '${prop.default}' is one of the options`,
        )
      }
      if (prop.type === 'json') {
        assert.ok(prop.default !== null && typeof prop.default === 'object', `${desc.name}.${prop.name}: json default is an object or array`)
      }
    }
  }
})

test('displayOptions only reference properties that exist on the same node', () => {
  for (const desc of listNodeTypes()) {
    const names = new Set(desc.properties.map((p) => p.name))
    for (const prop of desc.properties) {
      for (const key of ['show', 'hide']) {
        const refs = prop.displayOptions && prop.displayOptions[key]
        if (!refs) continue
        for (const refName of Object.keys(refs)) {
          assert.ok(names.has(refName), `${desc.name}.${prop.name}: displayOptions.${key} references unknown property '${refName}'`)
          assert.ok(Array.isArray(refs[refName]), `${desc.name}.${prop.name}: displayOptions.${key}.${refName} is an array`)
        }
      }
    }
  }
})

test('trigger shapes: no inputs, one main output; multi-output nodes are as described', () => {
  for (const name of ['webhook', 'schedule', 'manualTrigger', 'errorTrigger', 'formTrigger', 'executeWorkflowTrigger']) {
    const desc = getNodeType(name)
    assert.deepStrictEqual(desc.inputs, [], `${name}: triggers have no inputs`)
    assert.deepStrictEqual(desc.outputs, ['main'], `${name}: one main output`)
  }
  assert.deepStrictEqual(getNodeType('if').outputs, ['main', 'main'], 'If has true/false outputs')
  assert.strictEqual(getNodeType('switch').outputs.length, 3, 'Switch ships with three outputs')
  assert.deepStrictEqual(getNodeType('merge').inputs, ['main', 'main'], 'Merge takes two inputs')
  assert.strictEqual(getNodeType('webhook').webhooks, true, 'Webhook declares webhooks')
})

test('credentials are declared only where the node genuinely needs one', () => {
  const http = getNodeType('httpRequest')
  assert.ok(Array.isArray(http.credentials) && http.credentials.length > 0, 'HTTP Request declares credentials')
  assert.ok(http.credentials.every((c) => c.required === false), 'HTTP Request credentials are optional')
  // MERGE-2 (AF-011/012): the four shipped integration nodes genuinely
  // need a credential — exactly one required entry naming the
  // provider's type. MERGE-5 (AF-021): the same rule covers all 100
  // integration nodes, derived from the live registry instead of a
  // hardcoded four.
  const INTEGRATION_CREDENTIALS = {}
  for (const adapter of listIntegrations()) {
    INTEGRATION_CREDENTIALS[adapter.id] = adapter.credentialType
  }
  for (const desc of listNodeTypes()) {
    if (desc.name === 'httpRequest') continue
    if (desc.name in INTEGRATION_CREDENTIALS) {
      assert.deepStrictEqual(
        desc.credentials,
        [{ name: INTEGRATION_CREDENTIALS[desc.name], required: true }],
        `${desc.name}: declares exactly its provider credential, required`,
      )
      continue
    }
    assert.ok(!desc.credentials || desc.credentials.length === 0, `${desc.name}: declares no credentials`)
  }
})

test('registerNodeType rejects duplicates and descriptions without defaults', () => {
  assert.throws(
    () => registerNodeType({ ...getNodeType('webhook'), properties: [] }),
    /already registered/,
  )
  const bad = {
    name: 'badNode',
    displayName: 'Bad Node',
    group: ['transform'],
    version: 1,
    inputs: ['main'],
    outputs: ['main'],
    properties: [{ name: 'x', displayName: 'X', type: 'string' }],
    defaults: { name: 'Bad Node' },
  }
  assert.throws(() => registerNodeType(bad), /needs a default/)
  assert.strictEqual(getNodeType('badNode'), undefined, 'rejected node is not registered')
})

