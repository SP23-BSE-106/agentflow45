/**
 * Agent-naming surfaces (Lane D): everywhere the product refers to an
 * agent it uses the agent's proper name — never generic "workflow" /
 * "this workflow" / "Your workflow" / "Untitled" / a raw id in
 * user-visible text. Internal identifiers (routes, fields, node type
 * names) are untouched and out of scope here.
 *
 * Grep-based copy test over the UI surfaces + one behavioural check
 * (guest display name derivation in loadGuestWorkflow).
 */
'use strict'

require('../hooks.cjs')

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const { test, assert, run } = require('../harness.cjs')

const ROOT = path.join(__dirname, '..', '..', '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const SURFACES = [
  'src/app/page.tsx',
  'src/app/testing-sandbox/page.tsx',
  'src/app/workflow-builder/page.tsx',
  'src/app/dashboard/agents/page.tsx',
  'src/app/dashboard/analytics/page.tsx',
  'src/app/dashboard/analytics/CostPanel.tsx',
  'src/app/dashboard/deployment/page.tsx',
  'src/app/dashboard/billing/page.tsx',
  'src/components/billing/BillingSection.tsx',
  'src/components/copilot/CopilotPanel.tsx',
  'src/components/layout/DashboardLayout.tsx',
  'src/components/layout/PublicLayout.tsx',
  'src/components/ui/Sidebar.tsx',
  'src/lib/guestWorkflow.ts',
]

// Phrases that portray an agent as a generic workflow / placeholder / id.
const BANNED = [
  'Your workflow',
  'your workflow',
  'this workflow',
  'This workflow',
  'the workflow saved',
  'Chat with your workflow',
  'workflow runs a month',
  'Workflow Builder',
  'Workflow steps',
  'Failed to run workflow',
  'Plan workflow',
  'Load a workflow',
  'What should this workflow do',
  'Another helper',
  'runId.slice(0, 8)',
]

test('surfaces: no generic workflow/placeholder/id copy on agent surfaces', () => {
  for (const rel of SURFACES) {
    const src = read(rel)
    for (const phrase of BANNED) {
      assert.ok(!src.includes(phrase), `${rel} still shows ${JSON.stringify(phrase)}`)
    }
  }
})

test('sandbox: header, speaker label, suggestions and input name the agent', () => {
  const src = read('src/app/testing-sandbox/page.tsx')
  assert.ok(src.includes('`Try it out: ${displayName}`'), 'sandbox title must name the agent')
  assert.ok(src.includes('msg.role === "user" ? "You" : displayName'), 'chat bubbles need a speaker label with the agent name')
  assert.ok(src.includes('Suggested questions for {displayName}'), 'suggested questions must be tied to the agent by name')
  assert.ok(src.includes('placeholder={`Message ${displayName}…`}'), 'input must name the agent')
  assert.ok(!src.includes('"Your workflow"'), 'guest fallback must not be Your workflow')
})

test('connected agents: ask step trace names caller, callee, question and answer', () => {
  const runner = read('src/lib/workflow/nodeRunner.ts')
  assert.ok(runner.includes('${callerName} asked ${result.agentName}'), 'ask step summary must name caller and callee')
  assert.ok(runner.includes('askedAgent'), 'trace must carry the asked agent by name')
  const sidebar = read('src/components/ui/Sidebar.tsx')
  assert.ok(!sidebar.includes('Run helpers together'), 'removed run-together page must not be in nav')
  assert.ok(!sidebar.includes('name: "Teams"'), 'removed Teams page must not be in nav')
})

test('analytics + run history: runs carry the agent name, never an id', () => {
  const page = read('src/app/dashboard/analytics/page.tsx')
  assert.ok(page.includes('<th>Agent</th>'), 'run history needs an Agent column')
  assert.ok(page.includes('run.agentName ?? "Agent name not recorded"'), 'run row must show agent name or honest fallback')
  const cost = read('src/app/dashboard/analytics/CostPanel.tsx')
  assert.ok(!cost.includes('runId.slice'), 'cost panel must never show a run id as the agent')
})

test('builder + nav: Agent Builder label, agent copy', () => {
  assert.ok(read('src/components/layout/DashboardLayout.tsx').includes('title: "Agent Builder"'))
  assert.ok(read('src/components/ui/Sidebar.tsx').includes('name: "Agent Builder"'))
  const builder = read('src/app/workflow-builder/page.tsx')
  assert.ok(builder.includes('placeholder="What should this agent do?"'))
  assert.ok(builder.includes('title="Agent builder"'))
})

test('guest name: persona name wins, Untitled/Your workflow never shown', () => {
  const src = read('src/lib/guestWorkflow.ts')
  const compiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const loadWith = (store) => {
    const mod = { exports: {} }
    const fakeWindow = {
      localStorage: {
        getItem: () => JSON.stringify(store),
        setItem: () => {},
        removeItem: () => {},
      },
    }
    new Function('module', 'exports', 'require', 'window', compiled)(mod, mod.exports, require, fakeWindow)
    return mod.exports.loadGuestWorkflow()
  }
  const graph = { nodes: [{ id: 't', name: 'Start', type: 'trigger' }], edges: [] }
  assert.strictEqual(
    loadWith({ workflow: graph, persona: { name: 'Shop Buddy Agent' } }).name,
    'Shop Buddy Agent',
  )
  assert.strictEqual(loadWith({ workflow: graph, name: 'Untitled Draft (3)' }).name, 'Your agent')
  assert.strictEqual(loadWith({ workflow: graph }).name, 'Your agent')
})


test('no competitor references user-visible; n8n stays only as a catalog app', () => {
  const competitor = /\b(n8n|zapier|make\.com|integromat|power automate|workato|pipedream|ifttt)\b/i
  const walk = (dir) =>
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
      const rel = `${dir}/${e.name}`
      return e.isDirectory() ? walk(rel) : /\.(tsx|ts)$/.test(e.name) ? [rel] : []
    })
  for (const rel of [...walk('src/app'), ...walk('src/components')]) {
    assert.ok(!competitor.test(read(rel)), `${rel} references a competitor automation tool`)
  }
  // The one allowed place: the integrations catalog listing.
  assert.ok(read('src/lib/integrations/catalog-meta.ts').includes('id: "n8n"'), 'n8n catalog app must stay')
})

test('agents are never labelled automations on user-visible surfaces', () => {
  const files = [
    ...SURFACES,
    'src/app/dashboard/agents/create/page.tsx',
    'src/components/triggers/WebhookPanel.tsx',
    'src/lib/templates/seeds.ts',
    'src/lib/workflow/guestValidation.ts',
  ]
  for (const rel of files) {
    // Code comments are internal; strip comment-only lines before checking copy.
    const copy = read(rel)
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n')
    assert.ok(!/automation/i.test(copy), `${rel} labels an agent an automation`)
  }
})

if (require.main === module) {
  run()
}
