/**
 * Autopilot editor / debugger / optimizer tests (AF-009 / AF-008).
 *
 * Fixed behaviour under test:
 * - Edits are structured patches, never whole-workflow rewrites: the
 *   nodes and connections an edit does not touch are byte-identical
 *   afterwards (proved by hashing the untouched subgraph, and by an
 *   explicit edge diff where the edit legitimately adds one).
 * - Asking for an approval is refused in plain words (human
 *   approvals are removed, eval-fix R3) - no wait gate is inserted;
 *   two steps run in parallel by branching into a merge; the model
 *   is replaced on every llm step; failures-to-Slack without a URL
 *   is refused with a plain-words explanation, never an invented URL.
 * - The debugger names the failing step and its cause, proposes a
 *   validated patch, and refuses to apply a fix that needs approval
 *   until the caller approves it.
 * - The optimizer reports waste (naming step + saving) and never
 *   changes anything; a clean workflow reports nothing.
 * - The handler wires it all: plan / edit / debug / optimize actions
 *   on POST /api/agents/generate answer without a model call.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')

const { generateWorkflowFromPrompt } = require('@/lib/ai/workflow-generator')
const { parseEditIntent, applyPatch, untouchedHash } = require('@/lib/ai/workflow-editor')
const { analyseFailure, applyDebuggerFix } = require('@/lib/ai/debugger')
const { optimizeWorkflow } = require('@/lib/ai/optimizer')
const { validateWorkflow, stableWorkflowHash } = require('@/lib/workflow/canonical')
const generate = require('@/app/api/agents/generate/handler')

const EXAMPLE_PROMPT =
  'Build an automation that receives customer emails, categorises them, checks our knowledge base, drafts replies and asks me before sending.'
const NO_APPROVAL_PROMPT =
  'Receive customer emails, categorise them, check our knowledge base and draft replies.'
const RESEARCH_PROMPT = 'Research the question and fact-check the answer, then reply.'

function exampleDefinition() {
  const generated = generateWorkflowFromPrompt(EXAMPLE_PROMPT)
  assert.strictEqual(generated.ok, true, generated.ok ? '' : generated.error)
  return generated.definition
}

function noApprovalDefinition() {
  const generated = generateWorkflowFromPrompt(NO_APPROVAL_PROMPT)
  assert.strictEqual(generated.ok, true, generated.ok ? '' : generated.error)
  return generated.definition
}

function researchDefinition() {
  const generated = generateWorkflowFromPrompt(RESEARCH_PROMPT)
  assert.strictEqual(generated.ok, true, generated.ok ? '' : generated.error)
  return generated.definition
}

async function postGenerate(body) {
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body }),
  )
  return readJson(res)
}

test('autopilot editor: asking for an approval is refused, no wait gate is inserted', () => {
  const before = noApprovalDefinition()
  assert.ok(!before.nodes.some((n) => n.type === 'wait'), 'fixture has no approval gate yet')
  const parsed = parseEditIntent('add an approval before sending', before)
  assert.ok('error' in parsed, 'asking for an approval still parses into a patch')
  assert.match(parsed.error, /no longer exist/i, `wrong refusal: ${parsed.error}`)
  // Nothing changed: the definition is byte-identical, no wait node added.
  assert.ok(!before.nodes.some((n) => n.type === 'wait'), 'a wait node was added')
  assert.strictEqual(validateWorkflow(before).ok, true)
})

test('autopilot editor: research and fact-checking run in parallel through a merge', () => {
  const before = researchDefinition()
  const parsed = parseEditIntent('run research and fact-checking in parallel', before)
  assert.ok(!('error' in parsed), 'intent parses: ' + (parsed.error || ''))
  const applied = applyPatch(before, parsed.patch)
  assert.strictEqual(applied.ok, true, applied.ok ? '' : applied.error)
  assert.strictEqual(validateWorkflow(applied.definition).ok, true)
  const merge = applied.definition.nodes.find((n) => n.type === 'merge')
  assert.ok(merge, 'a merge node joins the branches')
  const research = applied.definition.nodes.find((n) => n.name === 'Research')
  const factCheck = applied.definition.nodes.find((n) => n.name === 'Fact Check')
  const incoming = applied.definition.edges.filter((e) => e.target === merge.id)
  assert.strictEqual(incoming.length, 2, 'both branches feed the merge')
  assert.ok(incoming.some((e) => e.source === research.id))
  assert.ok(incoming.some((e) => e.source === factCheck.id))
  // The only edge changes are the documented ones: A→B and B→S removed,
  // P→B, A→merge, B→merge, merge→S added. Every node except the merge
  // node itself is byte-identical (same id, type, config).
  const beforeNodes = new Map(before.nodes.map((n) => [n.id, JSON.stringify(n)]))
  for (const node of applied.definition.nodes) {
    if (node.id === merge.id) continue
    assert.strictEqual(JSON.stringify(node), beforeNodes.get(node.id), `node ${node.id} unchanged`)
  }
  const beforeEdges = new Set(before.edges.map((e) => `${e.source}>${e.target}:${e.label || ''}`))
  const afterEdges = new Set(applied.definition.edges.map((e) => `${e.source}>${e.target}:${e.label || ''}`))
  const removed = [...beforeEdges].filter((e) => !afterEdges.has(e))
  const added = [...afterEdges].filter((e) => !beforeEdges.has(e))
  assert.strictEqual(removed.length, 2, 'exactly two edges removed')
  assert.strictEqual(added.length, 4, 'exactly four edges added')
  assert.ok(added.every((e) => e.includes(merge.id) || e.endsWith(`>${factCheck.id}:`)), 'added edges are the branch/merge wiring')
})

test('autopilot editor: replace the model with Gemini updates every answer step', () => {
  const before = exampleDefinition()
  const parsed = parseEditIntent('replace the model with Gemini', before)
  assert.ok(!('error' in parsed), 'intent parses')
  const applied = applyPatch(before, parsed.patch)
  assert.strictEqual(applied.ok, true, applied.ok ? '' : applied.error)
  for (const node of applied.definition.nodes.filter((n) => n.type === 'llm')) {
    assert.strictEqual(node.config.model, 'gemini-3.5-flash-lite')
    assert.strictEqual(node.config.llmProvider, 'google')
  }
  const llmIds = new Set(before.nodes.filter((n) => n.type === 'llm').map((n) => n.id))
  assert.strictEqual(
    untouchedHash(before, llmIds),
    untouchedHash(applied.definition, llmIds),
    'everything outside the answer steps is byte-identical',
  )
})

test('autopilot editor: failures to Slack without a URL is refused, with one it is added', () => {
  const before = exampleDefinition()
  const refused = parseEditIntent('send failures to Slack', before)
  assert.ok('error' in refused, 'no URL means no patch')
  assert.match(refused.error, /Slack webhook URL/)
  assert.ok(refused.missing && refused.missing[0].includes('Slack webhook URL'))
  const url = 'https://hooks.slack.com/services/T000/B000/xyz'
  const parsed = parseEditIntent(`send failures to Slack at ${url}`, before)
  assert.ok(!('error' in parsed), 'intent parses with a URL')
  assert.strictEqual(parsed.patch.risky, true, 'an external send is risky')
  const applied = applyPatch(before, parsed.patch)
  assert.strictEqual(applied.ok, true, applied.ok ? '' : applied.error)
  assert.strictEqual(validateWorkflow(applied.definition).ok, true)
  const notify = applied.definition.nodes.find((n) => n.name === 'Notify Slack on Failure')
  assert.ok(notify, 'notify step added')
  assert.strictEqual(notify.config.url, url)
  const errorEdges = applied.definition.edges.filter((e) => e.target === notify.id && e.label === 'error')
  assert.ok(errorEdges.length >= 2, 'working steps get an error path to Slack')
})

test('autopilot editor: add and remove a named step, unknown edits get plain-words help', () => {
  const before = exampleDefinition()
  const added = parseEditIntent('add a fact-check step', before)
  assert.ok(!('error' in added), 'add parses')
  const appliedAdd = applyPatch(before, added.patch)
  assert.strictEqual(appliedAdd.ok, true)
  assert.ok(appliedAdd.definition.nodes.some((n) => n.name === 'Fact-Check' || n.name === 'Fact-check'))
  // No approval wait node exists any more (human approvals removed,
  // eval-fix R3), so the removal targets a step the definition has.
  const removed = parseEditIntent('remove the draft step', appliedAdd.definition)
  assert.ok(!('error' in removed), 'remove parses')
  assert.strictEqual(removed.patch.risky, true, 'removing a step is risky')
  const appliedRemove = applyPatch(appliedAdd.definition, removed.patch)
  assert.strictEqual(appliedRemove.ok, true, appliedRemove.ok ? '' : appliedRemove.error)
  assert.ok(!appliedRemove.definition.nodes.some((n) => n.name === 'Draft Reply'))
  assert.strictEqual(validateWorkflow(appliedRemove.definition).ok, true)
  const unknown = parseEditIntent('make it prettier and faster', before)
  assert.ok('error' in unknown)
  assert.match(unknown.error, /I understand these edits/)
})

test('autopilot debugger: a timeout gets a safe fix that applies without approval', () => {
  const definition = exampleDefinition()
  const trace = [
    { nodeId: 't', nodeName: 'Start', nodeType: 'webhook', status: 'success' },
    { nodeId: 'n1', nodeName: 'Categorise', nodeType: 'llm', status: 'success' },
    { nodeId: 'n2', nodeName: 'Check Knowledge Base', nodeType: 'rag', status: 'failed', error: 'Request timed out after 30 seconds' },
  ]
  const analysis = analyseFailure(trace, definition)
  assert.strictEqual(analysis.ok, true)
  assert.strictEqual(analysis.classification, 'timeout')
  assert.strictEqual(analysis.failingStep.nodeId, 'n2')
  assert.strictEqual(analysis.requiresApproval, false)
  assert.ok(analysis.recommendedPatch, 'timeout has a recommended patch')
  const applied = applyDebuggerFix(definition, analysis)
  assert.strictEqual(applied.ok, true, applied.ok ? '' : applied.error)
  assert.strictEqual(applied.definition.settings.timeoutMs, 120000)
  assert.strictEqual(validateWorkflow(applied.definition).ok, true)
})

test('autopilot debugger: a rejected key gets guidance, not a patch; a rate limit needs approval', () => {
  const definition = exampleDefinition()
  const keyTrace = [
    { nodeId: 'n1', nodeName: 'Categorise', nodeType: 'llm', status: 'failed', error: '401 Unauthorized — invalid API key' },
  ]
  const keyAnalysis = analyseFailure(keyTrace, definition)
  assert.strictEqual(keyAnalysis.ok, true)
  assert.strictEqual(keyAnalysis.classification, 'credentials')
  assert.strictEqual(keyAnalysis.recommendedPatch, null)
  const noFix = applyDebuggerFix(definition, keyAnalysis)
  assert.strictEqual(noFix.ok, false)
  assert.match(noFix.error, /no fix to apply/i)

  const rateTrace = [
    { nodeId: 'n3', nodeName: 'Draft Reply', nodeType: 'llm', status: 'failed', error: '429 Too Many Requests — rate limit exceeded' },
  ]
  const rateAnalysis = analyseFailure(rateTrace, definition)
  assert.strictEqual(rateAnalysis.ok, true)
  assert.strictEqual(rateAnalysis.classification, 'rate-limit')
  assert.strictEqual(rateAnalysis.requiresApproval, true)
  const refused = applyDebuggerFix(definition, rateAnalysis)
  assert.strictEqual(refused.ok, false)
  assert.match(refused.error, /approval/i)
  const approved = applyDebuggerFix(definition, rateAnalysis, { approved: true })
  assert.strictEqual(approved.ok, true, approved.ok ? '' : approved.error)
  assert.ok(approved.definition.nodes.some((n) => n.type === 'wait' && n.name === 'Wait Before Retry'))
  assert.strictEqual(validateWorkflow(approved.definition).ok, true)

  const empty = analyseFailure([{ nodeId: 't', nodeName: 'Start', status: 'success' }], definition)
  assert.strictEqual(empty.ok, false)
  assert.match(empty.error, /no failed step/i)
})

test('autopilot optimizer: waste is named with its saving, and a clean workflow reports nothing', () => {
  const wasteful = {
    id: 'wf_waste',
    version: 1,
    name: 'Wasteful',
    nodes: [
      { id: 't', name: 'Start', type: 'webhook', description: '', config: {} },
      { id: 'l1', name: 'Draft One', type: 'llm', description: '', config: { systemPrompt: 'Draft.', model: 'moonshotai/kimi-k3.1-pro' } },
      { id: 'l2', name: 'Draft Two', type: 'llm', description: '', config: { systemPrompt: 'Draft again.' } },
      { id: 'h1', name: 'Call API', type: 'httpRequest', description: '', config: { method: 'POST', url: 'https://example.com/hook' } },
      { id: 'h2', name: 'Call API Again', type: 'httpRequest', description: '', config: { method: 'POST', url: 'https://example.com/hook' } },
      { id: 'o', name: 'Return Answer', type: 'output', description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'l1' },
      { id: 'e2', source: 'l1', target: 'l2' },
      { id: 'e3', source: 'l2', target: 'h1' },
      { id: 'e4', source: 'h1', target: 'h2' },
      { id: 'e5', source: 'h2', target: 'o' },
    ],
    settings: { timeoutMs: 60000, maxRetries: 1, executionMode: 'sequential' },
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  }
  assert.strictEqual(validateWorkflow(wasteful).ok, true, 'fixture itself is valid')
  const before = stableWorkflowHash(wasteful)
  const report = optimizeWorkflow(wasteful)
  assert.strictEqual(stableWorkflowHash(wasteful), before, 'optimizer changes nothing')
  const kinds = report.findings.map((f) => f.kind)
  assert.ok(kinds.includes('sequential-model-calls'), 'two answer steps in a row')
  assert.ok(kinds.includes('repeated-api-request'), 'same address twice')
  assert.ok(kinds.includes('expensive-model'), 'expensive model on a draft')
  for (const finding of report.findings) {
    assert.ok(finding.stepNames.length > 0, 'finding names its step')
    assert.ok(finding.saving.length > 0, 'finding names its saving')
  }
  const clean = generateWorkflowFromPrompt('Remind me to water the plants.')
  assert.strictEqual(clean.ok, true)
  assert.deepStrictEqual(optimizeWorkflow(clean.definition).findings, [], 'clean workflow has no findings')
})

test('autopilot handler: plan / edit / debug / optimize actions answer without a model call', async () => {
  const planned = await postGenerate({ action: 'plan', prompt: EXAMPLE_PROMPT })
  assert.strictEqual(planned.ok, true, planned.error || '')
  assert.strictEqual(validateWorkflow(planned.definition).ok, true)
  assert.ok(
    !planned.definition.nodes.some((n) => n.type === 'wait' && n.config.resumeKind === 'form'),
    'planned graph still has an approval gate',
  )

  const definition = planned.definition
  const proposed = await postGenerate({ action: 'edit', definition, instruction: 'add an approval before sending' })
  assert.strictEqual(proposed.ok, false, 'asking for an approval still proposes a patch')
  assert.match(proposed.error || '', /no longer exist/i, `wrong refusal: ${proposed.error}`)
  const applied = await postGenerate({ action: 'edit', definition, instruction: 'add an approval before sending', apply: true })
  assert.strictEqual(applied.ok, false, 'asking for an approval with apply still applies one')
  assert.match(applied.error || '', /no longer exist/i, `wrong refusal: ${applied.error}`)

  const optimized = await postGenerate({ action: 'optimize', definition })
  assert.strictEqual(optimized.ok, true)
  assert.ok(Array.isArray(optimized.report.findings))

  const trace = [
    { nodeId: 'n1', nodeName: 'Categorise', nodeType: 'llm', status: 'failed', error: 'Request timed out after 30 seconds' },
  ]
  const debugged = await postGenerate({ action: 'debug', definition, trace, applyFix: true })
  assert.strictEqual(debugged.ok, true, debugged.error || '')
  assert.strictEqual(debugged.applied, true)
  assert.strictEqual(debugged.definition.settings.timeoutMs, 120000)

  const badDefinition = await postGenerate({ action: 'edit', definition: { nodes: 'nope', edges: [] }, instruction: 'add an approval before sending' })
  assert.strictEqual(badDefinition.ok, false)
  const noPrompt = await postGenerate({ action: 'plan', prompt: '' })
  assert.strictEqual(noPrompt.ok, false)
})
