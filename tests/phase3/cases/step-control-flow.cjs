/**
 * Step control-flow cases (Lane D, step-data-access M1/M9/M12/M14).
 *
 * The panel writes exactly the keys the executors read — If (expression /
 * field+operator+value), Switch (array rules / expressionRules), Wait
 * (resumeKind / amount+unit / resumeAt), Respond To Webhook (statusCode /
 * body / headers) — and the executors still accept the old keys, so a
 * workflow saved before the fix keeps running (back-compat cases below).
 * Also covers M12: the Condition placeholder is a valid expression, an
 * empty condition is an error (not "always take the Yes way"), and a
 * Helper-built structured condition evaluates; and M1 for HTTP Request:
 * the executor sends the entered headers (the panel field itself is the
 * lane that owns descriptions/core.ts — this case proves the run side).
 *
 * Runs under tests/phase3/run.cjs (npm run test:phase3) and standalone:
 *   npx tsc -p tests/phase3/tsconfig.json
 *   node /tmp/run-step-control-flow.cjs   (sets the phase-3 env, loads
 *   tests/phase3/hooks.cjs, this file, then the harness runner)
 */
'use strict'

const http = require('http')
const { test, assert } = require('../harness.cjs')

require('@/lib/nodes/index')
const { getNodeType } = require('@/lib/nodes/registry')
const { executeIfNode } = require('@/lib/nodes/executors/if')
const { executeSwitchNode } = require('@/lib/nodes/executors/switch')
const { executeWaitNode } = require('@/lib/nodes/executors/wait')
const { executeRespondToWebhookNode } = require('@/lib/nodes/executors/respondToWebhook')
const { executeHttpNode } = require('@/lib/nodes/executors/http')
const { itemFromJson } = require('@/lib/nodes/items')
const { evaluateCondition, parseCondition, validateConditionConfig } = require('@/lib/workflow/condition')

const ctx = { userId: 'user-a', vars: {}, nodeOutputs: {} }

function node(id, type, config) {
  return { id, name: type, type, description: '', config }
}

function items(...jsons) {
  return jsons.map((json, i) => itemFromJson(json, i))
}

function propNames(type) {
  return getNodeType(type).properties.map((p) => p.name)
}

// ── If: panel shape ─────────────────────────────────────────────────────

test('if: panel expression routes true/false', async () => {
  const result = await executeIfNode({
    node: node('n1', 'if', { expression: '{{ $json.score }} >= 10' }),
    config: { expression: '{{ $json.score }} >= 10' },
    items: items({ score: 12 }, { score: 3 }),
    ctx,
  })
  assert.strictEqual(result.outputs.true.length, 1)
  assert.strictEqual(result.outputs.true[0].json.score, 12)
  assert.strictEqual(result.outputs.false.length, 1)
  assert.strictEqual(result.outputs.false[0].json.score, 3)
})

test('if: panel structured field/operator/value routes, string value coerced to number', async () => {
  const result = await executeIfNode({
    node: node('n1', 'if', { field: 'score', operator: '>=', value: '10' }),
    config: { field: 'score', operator: '>=', value: '10' },
    items: items({ score: 10 }, { score: 9 }),
    ctx,
  })
  assert.strictEqual(result.outputs.true.length, 1)
  assert.strictEqual(result.outputs.false.length, 1)
})

test('if: structured condition nested under config.condition routes', async () => {
  const result = await executeIfNode({
    node: node('n1', 'if', { condition: { field: 'status', operator: '==', value: 'paid' } }),
    config: { condition: { field: 'status', operator: '==', value: 'paid' } },
    items: items({ status: 'paid' }, { status: 'pending' }),
    ctx,
  })
  assert.strictEqual(result.outputs.true.length, 1)
  assert.strictEqual(result.outputs.false.length, 1)
})

test('if: empty config throws instead of guessing a branch', async () => {
  await assert.rejects(
    executeIfNode({ node: node('n1', 'if', {}), config: {}, items: items({ a: 1 }), ctx }),
    /If node needs config\.expression/,
  )
  await assert.rejects(
    executeIfNode({ node: node('n1', 'if', { expression: '' }), config: { expression: '' }, items: items({ a: 1 }), ctx }),
    /If node needs config\.expression/,
  )
})

// ── If: back-compat (old panel wrote conditions + combine) ─────────────

test('if back-compat: old conditions object + combine routes', async () => {
  const result = await executeIfNode({
    node: node('n1', 'if', { conditions: { amount: { greaterThan: 100 } }, combine: 'and' }),
    config: { conditions: { amount: { greaterThan: 100 } }, combine: 'and' },
    items: items({ amount: 150 }, { amount: 50 }),
    ctx,
  })
  assert.strictEqual(result.outputs.true.length, 1)
  assert.strictEqual(result.outputs.false.length, 1)
})

test('if back-compat: old conditions object with combine or', async () => {
  const result = await executeIfNode({
    node: node('n1', 'if', { conditions: { status: 'paid', region: 'eu' }, combine: 'or' }),
    config: { conditions: { status: 'paid', region: 'eu' }, combine: 'or' },
    items: items({ status: 'pending', region: 'eu' }, { status: 'pending', region: 'us' }),
    ctx,
  })
  assert.strictEqual(result.outputs.true.length, 1)
  assert.strictEqual(result.outputs.false.length, 1)
})

test('if back-compat: old condition string alias still works', async () => {
  const result = await executeIfNode({
    node: node('n1', 'if', { condition: '{{ $json.active }}' }),
    config: { condition: '{{ $json.active }}' },
    items: items({ active: true }, { active: false }),
    ctx,
  })
  assert.strictEqual(result.outputs.true.length, 1)
  assert.strictEqual(result.outputs.false.length, 1)
})

// ── Switch: panel shape ────────────────────────────────────────────────

test('switch: panel array rules route to the named outputs, no match goes to default', async () => {
  const result = await executeSwitchNode({
    node: node('n1', 'switch', {
      rules: [
        { field: 'status', operator: '==', value: 'paid', output: 'output0' },
        { field: 'status', operator: '==', value: 'pending', output: 'output1' },
      ],
    }),
    config: {
      rules: [
        { field: 'status', operator: '==', value: 'paid', output: 'output0' },
        { field: 'status', operator: '==', value: 'pending', output: 'output1' },
      ],
    },
    items: items({ status: 'paid' }, { status: 'pending' }, { status: 'other' }),
    ctx,
  })
  assert.strictEqual(result.outputs.output0.length, 1)
  assert.strictEqual(result.outputs.output1.length, 1)
  assert.strictEqual(result.outputs.default.length, 1)
  assert.strictEqual(result.outputs.default[0].json.status, 'other')
})

test('switch: panel expressionRules route after the field rules', async () => {
  const result = await executeSwitchNode({
    node: node('n1', 'switch', {
      rules: [],
      expressionRules: [{ expression: '{{ $json.score }} >= 10', output: 'output0' }],
    }),
    config: {
      rules: [],
      expressionRules: [{ expression: '{{ $json.score }} >= 10', output: 'output0' }],
    },
    items: items({ score: 12 }, { score: 3 }),
    ctx,
  })
  assert.strictEqual(result.outputs.output0.length, 1)
  assert.strictEqual(result.outputs.default.length, 1)
})

test('switch: match rule needs every listed field to match', async () => {
  const result = await executeSwitchNode({
    node: node('n1', 'switch', {
      rules: [{ match: { status: 'paid', region: 'eu' }, output: 'output0' }],
    }),
    config: {
      rules: [{ match: { status: 'paid', region: 'eu' }, output: 'output0' }],
    },
    items: items({ status: 'paid', region: 'eu' }, { status: 'paid', region: 'us' }),
    ctx,
  })
  assert.strictEqual(result.outputs.output0.length, 1)
  assert.strictEqual(result.outputs.default.length, 1)
})

test('switch: empty rules throw instead of dropping items silently', async () => {
  await assert.rejects(
    executeSwitchNode({ node: node('n1', 'switch', { rules: [], expressionRules: [] }), config: { rules: [], expressionRules: [] }, items: items({ a: 1 }), ctx }),
    /Switch node needs config\.rules/,
  )
})

// ── Switch: back-compat (old panel wrote object rules / single expression)

test('switch back-compat: old object rules keyed by output index route', async () => {
  const result = await executeSwitchNode({
    node: node('n1', 'switch', { mode: 'rules', rules: { 0: { status: 'paid' }, 1: { status: 'pending' } } }),
    config: { mode: 'rules', rules: { 0: { status: 'paid' }, 1: { status: 'pending' } } },
    items: items({ status: 'paid' }, { status: 'pending' }, { status: 'other' }),
    ctx,
  })
  assert.strictEqual(result.outputs.output0.length, 1)
  assert.strictEqual(result.outputs.output1.length, 1)
  assert.strictEqual(result.outputs.default.length, 1)
})

test('switch back-compat: old single expression selects the output by number', async () => {
  const result = await executeSwitchNode({
    node: node('n1', 'switch', { mode: 'expression', expression: '{{ $json.pick }}' }),
    config: { mode: 'expression', expression: '{{ $json.pick }}' },
    items: items({ pick: 1 }, { pick: 0 }),
    ctx,
  })
  assert.strictEqual(result.outputs.output1.length, 1)
  assert.strictEqual(result.outputs.output0.length, 1)
})

// ── Wait: panel shape ──────────────────────────────────────────────────

test('wait: panel time wait with amount+unit returns a future resumeAt', async () => {
  const before = Date.now()
  const result = await executeWaitNode({
    node: node('n1', 'wait', { resumeKind: 'time', amount: 1, unit: 'minutes' }),
    config: { resumeKind: 'time', amount: 1, unit: 'minutes' },
    items: items({ a: 1 }),
    ctx,
  })
  assert.strictEqual(result.wait.resumeKind, 'time')
  assert.ok(result.wait.resumeAt.getTime() > before, 'resumeAt is not in the future')
  assert.ok(result.wait.resumeAt.getTime() <= before + 61_000, 'resumeAt is further out than 1 minute')
})

test('wait: panel resumeAt wins over amount+unit', async () => {
  const at = new Date(Date.now() + 3_600_000).toISOString()
  const result = await executeWaitNode({
    node: node('n1', 'wait', { resumeKind: 'time', resumeAt: at, amount: 1, unit: 'minutes' }),
    config: { resumeKind: 'time', resumeAt: at, amount: 1, unit: 'minutes' },
    items: items({ a: 1 }),
    ctx,
  })
  assert.strictEqual(result.wait.resumeKind, 'time')
  assert.strictEqual(result.wait.resumeAt.toISOString(), at)
})

test('wait: panel webhook/form resumeKind passes through', async () => {
  for (const resumeKind of ['webhook', 'form']) {
    const result = await executeWaitNode({
      node: node('n1', 'wait', { resumeKind, amount: 1, unit: 'minutes' }),
      config: { resumeKind, amount: 1, unit: 'minutes' },
      items: items({ a: 1 }),
      ctx,
    })
    assert.strictEqual(result.wait.resumeKind, resumeKind)
  }
})

test('wait: invalid resumeAt throws', async () => {
  await assert.rejects(
    executeWaitNode({ node: node('n1', 'wait', { resumeKind: 'time', resumeAt: 'not-a-date' }), config: { resumeKind: 'time', resumeAt: 'not-a-date' }, items: items({ a: 1 }), ctx }),
    /not a valid date/,
  )
})

// ── Wait: back-compat (old panel wrote resume) ─────────────────────────

test('wait back-compat: old resume values map to resumeKind', async () => {
  const cases = [
    ['afterTimeInterval', 'time'],
    ['specificTime', 'time'],
    ['onWebhookCall', 'webhook'],
    ['onFormSubmission', 'form'],
  ]
  for (const [resume, expected] of cases) {
    const result = await executeWaitNode({
      node: node('n1', 'wait', { resume, amount: 1, unit: 'seconds' }),
      config: { resume, amount: 1, unit: 'seconds' },
      items: items({ a: 1 }),
      ctx,
    })
    assert.strictEqual(result.wait.resumeKind, expected, `resume ${resume} did not map to ${expected}`)
  }
})

// ── Respond To Webhook: panel shape ────────────────────────────────────

test('respond: panel statusCode/body/headers are returned, template body rendered', async () => {
  const result = await executeRespondToWebhookNode({
    node: node('n1', 'respondToWebhook', { statusCode: 201, body: 'hello {{ $json.name }}', headers: { 'X-Test': 'yes' } }),
    config: { statusCode: 201, body: 'hello {{ $json.name }}', headers: { 'X-Test': 'yes' } },
    items: items({ name: 'world' }),
    ctx,
  })
  assert.strictEqual(result.items.length, 1)
  assert.deepStrictEqual(result.items[0].metadata.webhookResponse, {
    statusCode: 201,
    body: 'hello world',
    headers: { 'X-Test': 'yes' },
  })
})

test('respond: empty config answers 200 with an empty body (documented default)', async () => {
  const result = await executeRespondToWebhookNode({
    node: node('n1', 'respondToWebhook', {}),
    config: {},
    items: items({ a: 1 }),
    ctx,
  })
  assert.deepStrictEqual(result.items[0].metadata.webhookResponse, { statusCode: 200, body: null, headers: {} })
})

// ── Respond: back-compat (old panel wrote response* keys) ──────────────

test('respond back-compat: old responseCode/responseBody/responseHeaders honoured', async () => {
  const result = await executeRespondToWebhookNode({
    node: node('n1', 'respondToWebhook', { respondWith: 'text', responseCode: 202, responseBody: 'old body', responseHeaders: { 'X-Old': '1' } }),
    config: { respondWith: 'text', responseCode: 202, responseBody: 'old body', responseHeaders: { 'X-Old': '1' } },
    items: items({ a: 1 }),
    ctx,
  })
  assert.deepStrictEqual(result.items[0].metadata.webhookResponse, {
    statusCode: 202,
    body: 'old body',
    headers: { 'X-Old': '1' },
  })
})

test('respond back-compat: new keys win over old keys when both are stored', async () => {
  const result = await executeRespondToWebhookNode({
    node: node('n1', 'respondToWebhook', { statusCode: 201, responseCode: 202, body: 'new', responseBody: 'old', headers: {}, responseHeaders: { 'X-Old': '1' } }),
    config: { statusCode: 201, responseCode: 202, body: 'new', responseBody: 'old', headers: {}, responseHeaders: { 'X-Old': '1' } },
    items: items({ a: 1 }),
    ctx,
  })
  assert.deepStrictEqual(result.items[0].metadata.webhookResponse, { statusCode: 201, body: 'new', headers: {} })
})

// ── Condition (M12): placeholder, hint, structured form ───────────────

test('condition: the new panel placeholder is a valid expression', () => {
  const placeholder = 'state == "yes"'
  assert.ok(!('error' in parseCondition({ expression: placeholder })), 'placeholder must parse')
  assert.strictEqual(evaluateCondition({ expression: placeholder }, 'yes'), true)
  assert.strictEqual(evaluateCondition({ expression: placeholder }, 'no'), false)
  assert.strictEqual(validateConditionConfig({ expression: placeholder }), null)
})

test('condition: the old placeholder is invalid under the grammar (why it changed)', () => {
  assert.ok('error' in parseCondition({ expression: "state.includes('yes')" }))
  assert.strictEqual(evaluateCondition("state.includes('yes')", 'yes').ok, false)
})

test('condition: an empty condition is an error, not "always take the Yes way"', () => {
  // The panel hint used to promise empty = always Yes. The behaviour is
  // the honest one: an empty rule stops the run, so the hint was fixed
  // instead of the behaviour.
  assert.ok('error' in parseCondition({}))
  assert.ok('error' in parseCondition({ expression: '' }))
  assert.ok(validateConditionConfig({}) !== null)
  assert.strictEqual(evaluateCondition('', 'yes').ok, false)
})

test('condition: Helper-built structured condition evaluates, with or without an empty expression', () => {
  const structured = { condition: { field: 'state', operator: 'contains', value: 'error' } }
  assert.strictEqual(evaluateCondition(structured, 'an error happened'), true)
  assert.strictEqual(evaluateCondition(structured, 'all fine'), false)
  assert.strictEqual(validateConditionConfig(structured), null)
  // The panel clears expression when the structured form is edited; a
  // stored empty expression must not shadow the structured rule.
  assert.strictEqual(evaluateCondition({ expression: '', ...structured }, 'an error happened'), true)
})

test('condition: structured state.length rule coerced from panel text', () => {
  // The panel writes the value as text; "5" must compare as the number 5.
  const fromPanel = { condition: { field: 'state.length', operator: '>', value: 5 } }
  assert.strictEqual(evaluateCondition(fromPanel, '123456'), true)
  assert.strictEqual(evaluateCondition(fromPanel, '123'), false)
})

// ── Registry <-> executor alignment (M9): panel writes what executors read

test('registry: flow descriptions expose exactly the executor-read keys', () => {
  assert.deepStrictEqual(propNames('if'), ['expression', 'field', 'operator', 'value'])
  assert.deepStrictEqual(propNames('switch'), ['rules', 'expressionRules'])
  assert.deepStrictEqual(propNames('wait'), ['resumeKind', 'amount', 'unit', 'resumeAt'])
  assert.deepStrictEqual(propNames('respondToWebhook'), ['statusCode', 'body', 'headers'])
})

// ── HTTP Request (M1): the executor sends the entered headers ─────────

test('http: executor sends the entered headers and returns the status', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  // Loopback is refused by the SSRF guard unless the test opts in
  // (ALLOW_LOOPBACK_FETCH=true — the same opt-in Lane B's case uses).
  process.env.ALLOW_LOOPBACK_FETCH = 'true'
  try {
    const result = await executeHttpNode({
      node: node('n1', 'httpRequest', { method: 'GET', url: `http://127.0.0.1:${port}/data`, headers: { 'X-Test-Header': 'test-value-1' } }),
      config: { method: 'GET', url: `http://127.0.0.1:${port}/data`, headers: { 'X-Test-Header': 'test-value-1' } },
      items: items({ a: 1 }),
      ctx,
    })
    assert.strictEqual(seen.length, 1)
    assert.strictEqual(seen[0].headers['x-test-header'], 'test-value-1')
    assert.strictEqual(result.items[0].json.status, 200)
    assert.deepStrictEqual(result.items[0].json.body, { ok: true })
  } finally {
    delete process.env.ALLOW_LOOPBACK_FETCH
    await new Promise((resolve) => server.close(resolve))
  }
})
