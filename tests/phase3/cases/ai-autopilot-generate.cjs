/**
 * Autopilot generate tests (AF-008).
 *
 * Fixed behaviour under test:
 * - planWorkflow turns the roadmap's example prompt into a plan with
 *   a webhook trigger, categorise + rag + draft steps — and NO approval
 *   gate: human approvals are removed (eval-fix R3), so "asks me before
 *   sending" adds no wait node and the run completes on its own. The
 *   planner still reports what it leaves out (Slack/email with no URL)
 *   instead of inventing it.
 * - generateWorkflowFromPrompt returns a valid canonical v1
 *   definition whose stable hash survives a rename and changes on a
 *   config change; an invalid graph is rejected by
 *   toCanonicalDefinition with a plain-words error.
 * - routeModel picks a grounded model from the provider registry
 *   only, falls back with a reason, and errors honestly when nothing
 *   is available; replaceModelPatch targets the exact config keys
 *   the runner reads (model + llmProvider).
 * - Maker no-regression: the short-prompt design path
 *   (expandCompactWorkflow + validateGeneratedWorkflow) still works,
 *   and both generate prompts now carry the no-approval rule instead
 *   of the old approval rule.
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const { planWorkflow, extractUrl } = require('@/lib/ai/planner')
const { generateWorkflowFromPrompt, buildGraphFromPlan } = require('@/lib/ai/workflow-generator')
const { routeModel, replaceModelPatch, costTierOf } = require('@/lib/ai/model-router')
const { validateWorkflow, stableWorkflowHash } = require('@/lib/workflow/canonical')
const { expandCompactWorkflow, validateGeneratedWorkflow, GENERATE_SYSTEM_PROMPT } = require('@/lib/workflow/generate')
const { MAKER_SKILL_PROMPT } = require('@/lib/workflow/makerSkill')
const { applyPatch } = require('@/lib/ai/workflow-editor')

const EXAMPLE_PROMPT =
  'Build an automation that receives customer emails, categorises them, checks our knowledge base, drafts replies and asks me before sending.'

const SIMPLE_WORKFLOW = {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Answer the question.' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'l'], ['l', 'o']],
}

test('autopilot planner: example prompt plans webhook + categorise + rag + draft, no approval gate', () => {
  const plan = planWorkflow(EXAMPLE_PROMPT)
  assert.strictEqual(plan.trigger, 'webhook')
  const keys = plan.requirements.map((r) => r.key)
  assert.ok(keys.includes('classify'), 'plan names categorise')
  assert.ok(keys.includes('rag'), 'plan names the knowledge base')
  assert.ok(keys.includes('draft'), 'plan names drafting')
  assert.ok(!keys.includes('approval'), 'plan still names an approval requirement')
  assert.deepStrictEqual(plan.missing, [], 'nothing is missing for the example prompt')
  assert.ok(!plan.steps.some((s) => s.type === 'wait'), 'plan still has a wait step for approval')
  assert.ok(plan.steps.some((s) => s.type === 'rag'), 'plan has a rag step')
})

test('autopilot planner: Slack with no URL is reported missing, never invented', () => {
  const plan = planWorkflow('When a ticket arrives, send a message to Slack.')
  assert.ok(plan.missing.some((m) => m.includes('Slack')), 'missing names Slack')
  assert.ok(!plan.steps.some((s) => s.type === 'httpRequest'), 'no send step without a URL')
})

test('autopilot planner: Slack with a URL gets a real send step', () => {
  const url = 'https://hooks.slack.com/services/T000/B000/abc'
  const plan = planWorkflow(`When a ticket arrives, send a message to Slack at ${url}.`)
  const send = plan.steps.find((s) => s.type === 'httpRequest')
  assert.ok(send, 'plan has a send step')
  assert.strictEqual(send.config.url, url)
  assert.strictEqual(send.config.method, 'POST')
  assert.ok(!plan.missing.some((m) => m.includes('Slack')), 'Slack is not missing')
})

test('autopilot planner: schedule and ask-agent prompts pick the right shapes', () => {
  assert.strictEqual(planWorkflow('Every morning, summarise the inbox.').trigger, 'schedule')
  const ask = planWorkflow('Ask the billing agent about refunds, then reply.')
  const askStep = ask.steps.find((s) => s.type === 'executeWorkflow')
  assert.ok(askStep, 'plan has an ask step')
  assert.strictEqual(askStep.config.workflowName, 'billing')
  assert.strictEqual(extractUrl('see https://example.com/x.'), 'https://example.com/x')
  assert.strictEqual(extractUrl('no url here'), null)
})

test('autopilot planner: a vague prompt still plans a runnable flow', () => {
  const plan = planWorkflow('Remind me to water the plants.')
  assert.strictEqual(plan.trigger, 'manualTrigger')
  assert.ok(plan.steps.some((s) => s.type === 'llm'), 'plan has an answer step')
  const generated = generateWorkflowFromPrompt('Remind me to water the plants.')
  assert.strictEqual(generated.ok, true)
  assert.strictEqual(validateWorkflow(generated.definition).ok, true)
})

test('autopilot generator: example prompt produces a valid canonical v1 definition', () => {
  const generated = generateWorkflowFromPrompt(EXAMPLE_PROMPT)
  assert.strictEqual(generated.ok, true, generated.ok ? '' : generated.error)
  assert.strictEqual(generated.definition.version, 1)
  assert.strictEqual(validateWorkflow(generated.definition).ok, true)
  const types = generated.definition.nodes.map((n) => n.type)
  assert.ok(types.includes('webhook'), 'definition starts on a webhook')
  assert.ok(types.includes('rag'), 'definition checks the knowledge base')
  assert.ok(types.includes('output'), 'definition ends on output')
  assert.ok(
    !generated.definition.nodes.some((n) => n.type === 'wait' && n.config.resumeKind === 'form'),
    'definition still waits for approval',
  )
})

test('autopilot generator: hash is stable across a rename, changes on a config change', () => {
  const generated = generateWorkflowFromPrompt(EXAMPLE_PROMPT)
  assert.strictEqual(generated.ok, true)
  const renamed = JSON.parse(JSON.stringify(generated.definition))
  renamed.name = 'A Completely Different Name'
  assert.strictEqual(stableWorkflowHash(renamed), generated.hash, 'rename keeps the hash')
  const changed = JSON.parse(JSON.stringify(generated.definition))
  const rag = changed.nodes.find((n) => n.type === 'rag')
  rag.config.topK = 5
  assert.notStrictEqual(stableWorkflowHash(changed), generated.hash, 'config change changes the hash')
})

test('autopilot generator: parallel research + fact-check plans as branches', () => {
  const generated = generateWorkflowFromPrompt('Research the question and fact-check it in parallel, then reply.')
  assert.strictEqual(generated.ok, true)
  assert.ok(generated.plan.requirements.some((r) => r.key === 'parallel'))
  assert.strictEqual(validateWorkflow(generated.definition).ok, true)
  assert.ok(buildGraphFromPlan(generated.plan).nodes.length >= 4)
})

test('autopilot canonical gate: a cyclic graph is rejected, a good graph passes', () => {
  const good = generateWorkflowFromPrompt(EXAMPLE_PROMPT)
  assert.strictEqual(good.ok, true)
  const { toCanonicalDefinition } = require('@/lib/workflow/generate')
  const cyclic = JSON.parse(JSON.stringify(good.definition))
  const first = cyclic.nodes[0]
  const last = cyclic.nodes[cyclic.nodes.length - 1]
  cyclic.edges.push({ id: 'e-cycle', source: last.id, target: first.id })
  const rejected = toCanonicalDefinition(cyclic)
  assert.ok('error' in rejected, 'cyclic graph is rejected')
  assert.match(rejected.error, /cycle/i)
  const accepted = toCanonicalDefinition(good.definition)
  assert.ok(!('error' in accepted), 'valid graph passes the gate')
  assert.strictEqual(accepted.hash, good.hash)
})

test('autopilot model router: drafting routes to the cheap Google lite model', () => {
  const routed = routeModel('draft', { availableProviderIds: ['google'] })
  assert.strictEqual(routed.ok, true)
  assert.strictEqual(routed.providerId, 'google')
  assert.strictEqual(routed.model, 'gemini-3.5-flash-lite')
  assert.strictEqual(routed.costTier, 'low')
  assert.strictEqual(costTierOf('moonshotai/kimi-k3.1-pro'), 'high')
  assert.strictEqual(costTierOf('gemini-3.5-flash-lite'), 'low')
})

test('autopilot model router: preference falls back with a reason, empty availability errors', () => {
  const fellBack = routeModel('reasoning', { availableProviderIds: ['google'] })
  assert.strictEqual(fellBack.ok, true)
  assert.strictEqual(fellBack.providerId, 'google')
  assert.match(fellBack.reason, /no usable key/i)
  const aliased = routeModel('draft', { availableProviderIds: ['google'], preferredProviderId: 'gemini' })
  assert.strictEqual(aliased.ok, true)
  assert.strictEqual(aliased.providerId, 'google')
  const none = routeModel('draft', { availableProviderIds: [] })
  assert.strictEqual(none.ok, false)
  assert.match(none.error, /No provider/i)
  const unknown = routeModel('draft', { availableProviderIds: ['google'], preferredProviderId: 'no-such-provider' })
  assert.strictEqual(unknown.ok, false)
})

test('autopilot model router: replace-model patch targets the keys the runner reads', () => {
  const generated = generateWorkflowFromPrompt(EXAMPLE_PROMPT)
  assert.strictEqual(generated.ok, true)
  const replaced = replaceModelPatch(generated.definition, 'Gemini')
  assert.ok(!('error' in replaced), 'Gemini resolves to the Google preset')
  const applied = applyPatch(generated.definition, replaced.patch)
  assert.strictEqual(applied.ok, true, applied.ok ? '' : applied.error)
  for (const node of applied.definition.nodes.filter((n) => n.type === 'llm')) {
    assert.strictEqual(node.config.model, 'gemini-3.5-flash-lite')
    assert.strictEqual(node.config.llmProvider, 'google')
  }
  const bad = replaceModelPatch(generated.definition, 'no-such-provider')
  assert.ok('error' in bad)
  const noLlm = { ...generated.definition, nodes: generated.definition.nodes.filter((n) => n.type !== 'llm') }
  const none = replaceModelPatch(noLlm, 'google')
  assert.ok('error' in none, 'no llm node means no model to replace')
})

test('autopilot maker no-regression: short prompts still expand and validate', () => {
  const expanded = expandCompactWorkflow(SIMPLE_WORKFLOW)
  assert.ok(!('error' in expanded), 'simple workflow expands')
  assert.strictEqual(validateGeneratedWorkflow(expanded.workflow, 'Answer questions'), null)
  assert.doesNotMatch(GENERATE_SYSTEM_PROMPT, /APPROVAL RULE: when the user asks for approval/)
  assert.doesNotMatch(MAKER_SKILL_PROMPT, /APPROVAL RULE: when the user asks for approval/)
  assert.match(GENERATE_SYSTEM_PROMPT, /NO-APPROVAL RULE/)
  assert.match(MAKER_SKILL_PROMPT, /NO-APPROVAL RULE/)
  assert.ok(MAKER_SKILL_PROMPT.includes('executeWorkflow'), 'maker prompt still covers all 23 types')
})
