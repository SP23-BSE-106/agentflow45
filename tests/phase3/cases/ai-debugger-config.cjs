/**
 * AF-010 debugger — config fixes, provider failures, safe apply.
 *
 * Fixed behaviour under test:
 * - A provider that is itself down (500/502/503) classifies as
 *   'provider' and gets a wait-before-retry patch that needs approval.
 * - A 'config' failure gets a real fix when the node's own config is
 *   provably wrong against its registry description: a bad option
 *   value corrected to the option it meant, a number given as text
 *   coerced, a mistyped field name renamed. A missing required value
 *   is never invented — that stays guidance.
 * - Every proposed patch is validated against the canonical v1 gate
 *   before it is shown: a wait step before the trigger (which has
 *   nothing feeding into it) is never offered.
 * - applySafeFix applies a config-only fix in one click and then
 *   re-validates the workflow AND the fixed node's config; risky
 *   fixes are refused without approval, and a fix with no patch is
 *   refused with a plain-words reason.
 * - The generate handler's debug action wires it all: proposal first,
 *   apply on request, approval enforced for risky fixes.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')

const { analyseFailure, applyDebuggerFix, applySafeFix, proposeConfigFix } = require('@/lib/ai/debugger')
const { validateNodeConfig } = require('@/lib/nodes/schemas')
const { validateWorkflow } = require('@/lib/workflow/canonical')
const generate = require('@/app/api/agents/generate/handler')

function definition() {
  return {
    id: 'wf_dbg',
    version: 1,
    name: 'Debug Fixture',
    nodes: [
      { id: 't', name: 'Start', type: 'webhook', description: '', config: {} },
      { id: 'h1', name: 'Call API', type: 'httpRequest', description: '', config: { method: 'POST', url: 'https://example.com/hook' } },
      { id: 'w1', name: 'Wait a While', type: 'wait', description: '', config: { resumeKind: 'time', amount: 1, unit: 'minutes' } },
      { id: 'o', name: 'Return Answer', type: 'output', description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'h1' },
      { id: 'e2', source: 'h1', target: 'w1' },
      { id: 'e3', source: 'w1', target: 'o' },
    ],
    settings: { timeoutMs: 60000, maxRetries: 1, executionMode: 'sequential' },
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  }
}

function withConfig(nodeId, config) {
  const def = definition()
  const node = def.nodes.find((n) => n.id === nodeId)
  node.config = config
  return def
}

async function postGenerate(body) {
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body }),
  )
  return readJson(res)
}

test('debugger config: a provider outage classifies as provider and needs approval for the retry pause', () => {
  const def = definition()
  const trace = [
    { nodeId: 't', nodeName: 'Start', nodeType: 'webhook', status: 'success' },
    { nodeId: 'h1', nodeName: 'Call API', nodeType: 'httpRequest', status: 'failed', error: '503 Service Temporarily Unavailable — model overloaded' },
  ]
  const analysis = analyseFailure(trace, def)
  assert.strictEqual(analysis.ok, true)
  assert.strictEqual(analysis.classification, 'provider')
  assert.strictEqual(analysis.failingStep.nodeId, 'h1')
  assert.strictEqual(analysis.previousStep.nodeId, 't', 'the step before the failure is named')
  assert.strictEqual(analysis.requiresApproval, true, 'a structural fix is ask-first')
  assert.ok(analysis.recommendedPatch, 'a retry pause is proposed')
  const refused = applyDebuggerFix(def, analysis)
  assert.strictEqual(refused.ok, false)
  assert.match(refused.error, /approval/i)
  const approved = applyDebuggerFix(def, analysis, { approved: true })
  assert.strictEqual(approved.ok, true, approved.ok ? '' : approved.error)
  assert.ok(approved.definition.nodes.some((n) => n.type === 'wait' && n.name === 'Wait Before Retry'))
  assert.strictEqual(validateWorkflow(approved.definition).ok, true)
})

test('debugger config: a bad option value is corrected to the option it meant', () => {
  const def = withConfig('h1', { method: 'get', url: 'https://example.com/hook' })
  assert.strictEqual(validateNodeConfig('httpRequest', def.nodes.find((n) => n.id === 'h1').config).ok, false, 'the bad option fails the schema first')
  const step = { nodeId: 'h1', nodeName: 'Call API', nodeType: 'httpRequest', status: 'failed', error: 'Missing field: method is not a valid option' }
  const patch = proposeConfigFix(step, def)
  assert.ok(patch, 'a fix is proposed')
  assert.strictEqual(patch.risky, false, 'a config-only fix is not risky')
  assert.strictEqual(patch.ops[0].op, 'updateNode')
  assert.strictEqual(patch.ops[0].config.method, 'GET')

  const analysis = analyseFailure([step], def)
  assert.strictEqual(analysis.ok, true)
  assert.strictEqual(analysis.classification, 'config')
  assert.ok(analysis.recommendedPatch, 'the config failure carries the fix')
  assert.strictEqual(analysis.requiresApproval, false, 'one click applies a config-only fix')

  const fixed = applySafeFix(def, analysis)
  assert.strictEqual(fixed.ok, true, fixed.ok ? '' : fixed.error)
  assert.strictEqual(fixed.revalidated, true, 'the result was re-validated after applying')
  const node = fixed.definition.nodes.find((n) => n.id === 'h1')
  assert.strictEqual(node.config.method, 'GET')
  assert.strictEqual(validateNodeConfig('httpRequest', node.config).ok, true, 'the fixed node’s config validates')
  assert.strictEqual(validateWorkflow(fixed.definition).ok, true)
})

test('debugger config: a number given as text is coerced, and a mistyped field name is renamed', () => {
  const waitDef = withConfig('w1', { resumeKind: 'time', amount: '5', unit: 'minutes' })
  const waitStep = { nodeId: 'w1', nodeName: 'Wait a While', nodeType: 'wait', status: 'failed', error: 'Missing field: amount must be a number' }
  const coerced = proposeConfigFix(waitStep, waitDef)
  assert.ok(coerced, 'a coercion fix is proposed')
  assert.strictEqual(coerced.ops[0].config.amount, 5)
  assert.strictEqual(typeof coerced.ops[0].config.amount, 'number')
  const appliedCoerced = applySafeFix(waitDef, analyseFailure([waitStep], waitDef))
  assert.strictEqual(appliedCoerced.ok, true, appliedCoerced.ok ? '' : appliedCoerced.error)
  assert.strictEqual(appliedCoerced.definition.nodes.find((n) => n.id === 'w1').config.amount, 5)

  const renamedDef = withConfig('h1', { methd: 'POST', url: 'https://example.com/hook' })
  const renamedStep = { nodeId: 'h1', nodeName: 'Call API', nodeType: 'httpRequest', status: 'failed', error: 'Missing field: method is required' }
  const renamed = proposeConfigFix(renamedStep, renamedDef)
  assert.ok(renamed, 'a rename fix is proposed')
  assert.strictEqual(renamed.ops[0].op, 'replaceNode', 'renaming needs a whole-config rewrite')
  const appliedRenamed = applySafeFix(renamedDef, analyseFailure([renamedStep], renamedDef))
  assert.strictEqual(appliedRenamed.ok, true, appliedRenamed.ok ? '' : appliedRenamed.error)
  const node = appliedRenamed.definition.nodes.find((n) => n.id === 'h1')
  assert.strictEqual(node.config.method, 'POST')
  assert.strictEqual(node.config.methd, undefined, 'the mistyped key is gone')
  assert.strictEqual(validateNodeConfig('httpRequest', node.config).ok, true)
})

test('debugger config: a missing required value is never invented', () => {
  const def = withConfig('h1', { method: 'POST' })
  const step = { nodeId: 'h1', nodeName: 'Call API', nodeType: 'httpRequest', status: 'failed', error: 'url is required' }
  assert.strictEqual(proposeConfigFix(step, def), null, 'no value exists to invent')
  const analysis = analyseFailure([step], def)
  assert.strictEqual(analysis.ok, true)
  assert.strictEqual(analysis.classification, 'config')
  assert.strictEqual(analysis.recommendedPatch, null)
  assert.match(analysis.nextStep, /check its settings/i)
  const noFix = applySafeFix(def, analysis)
  assert.strictEqual(noFix.ok, false)
  assert.match(noFix.error, /no fix to apply/i)
})

test('debugger config: a fix that cannot apply is never shown', () => {
  // The trigger itself is rate-limited: a wait step before it has
  // nothing feeding into it, so the patch cannot apply — the
  // analysis must drop it and say so instead of offering it.
  const def = definition()
  const trace = [
    { nodeId: 't', nodeName: 'Start', nodeType: 'webhook', status: 'failed', error: '429 Too Many Requests — rate limit exceeded' },
  ]
  const analysis = analyseFailure(trace, def)
  assert.strictEqual(analysis.ok, true)
  assert.strictEqual(analysis.classification, 'rate-limit')
  assert.strictEqual(analysis.recommendedPatch, null, 'an unappliable patch is dropped before it is shown')
  assert.match(analysis.nextStep, /cannot be added/i)
})

test('debugger handler: the debug action proposes the fix first, then applies it on request', async () => {
  const def = withConfig('h1', { method: 'get', url: 'https://example.com/hook' })
  const trace = [
    { nodeId: 't', nodeName: 'Start', nodeType: 'webhook', status: 'success' },
    { nodeId: 'h1', nodeName: 'Call API', nodeType: 'httpRequest', status: 'failed', error: 'Missing field: method is not a valid option' },
  ]
  const proposed = await postGenerate({ action: 'debug', definition: def, trace })
  assert.strictEqual(proposed.ok, true, proposed.error || '')
  assert.strictEqual(proposed.applied, false, 'ask-first: the proposal is shown before anything is applied')
  assert.strictEqual(proposed.analysis.classification, 'config')
  assert.ok(proposed.analysis.recommendedPatch, 'the fix is proposed')
  assert.strictEqual(proposed.analysis.previousStep.nodeId, 't', 'the step before the failure travels with the analysis')
  assert.strictEqual(proposed.analysis.failingStep.config.method, 'get', 'the failing node’s config travels with the analysis')

  const applied = await postGenerate({ action: 'debug', definition: def, trace, applyFix: true })
  assert.strictEqual(applied.ok, true, applied.error || '')
  assert.strictEqual(applied.applied, true, 'one click applies the config-only fix')
  assert.strictEqual(applied.definition.nodes.find((n) => n.id === 'h1').config.method, 'GET')
  assert.strictEqual(validateWorkflow(applied.definition).ok, true)

  // The provider failure is on a VALID workflow: a bad option value
  // on the same node would fail the executor before the provider is
  // ever reached, so the two failures belong to different runs. (A
  // patch is validated against the whole definition, so an unrelated
  // pre-existing invalid config would block it — see the report.)
  const validDef = definition()
  const providerTrace = [
    { nodeId: 'h1', nodeName: 'Call API', nodeType: 'httpRequest', status: 'failed', error: '502 Bad Gateway' },
  ]
  const providerProposed = await postGenerate({ action: 'debug', definition: validDef, trace: providerTrace })
  assert.strictEqual(providerProposed.analysis.classification, 'provider')
  assert.strictEqual(providerProposed.analysis.requiresApproval, true)
  const providerRefused = await postGenerate({ action: 'debug', definition: validDef, trace: providerTrace, applyFix: true })
  assert.strictEqual(providerRefused.applied, false, 'a risky fix is refused without approval')
  assert.match(providerRefused.error, /approval/i)
  const providerApproved = await postGenerate({ action: 'debug', definition: validDef, trace: providerTrace, applyFix: true, approved: true })
  assert.strictEqual(providerApproved.applied, true)
  assert.ok(providerApproved.definition.nodes.some((n) => n.type === 'wait'))
})
