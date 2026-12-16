/**
 * 2026-12-16 follow-ups (Zohaib):
 * 1. The name stays "Templates" (not "Starting structures"); the honest
 *    framing (template = preload structure you make yours) stays.
 * 2. The AI must design the agent from the prompt properly: select the
 *    nodes with proper logic, name steps for their job, write specific
 *    step instructions — different requests, visibly different agents.
 *    A weak design (multi-job request crushed into one generic step)
 *    earns one bounded critique retry; the better design wins.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, assert, req, readJson } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const generate = require('@/app/api/agents/generate/handler')
const {
  GENERATE_MAKER_SYSTEM_PROMPT,
  assessDesignQuality,
} = require('@/lib/workflow/generate')

const root = path.join(__dirname, '..', '..', '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

test('name: Templates everywhere, framing kept', async () => {
  const layout = read('src/components/layout/DashboardLayout.tsx')
  assert.ok(!layout.includes('Starting structures'), 'no Starting structures in layout')
  assert.ok(layout.includes('title: "Templates", href: "/dashboard/templates"'), 'nav/search title is Templates')
  const sidebar = read('src/components/ui/Sidebar.tsx')
  assert.ok(sidebar.includes('name: "Templates"'), 'sidebar says Templates')
  const browser = read('src/components/templates/TemplateBrowser.tsx')
  assert.ok(browser.includes('            Templates\n'), 'templates page heading is Templates')
  assert.ok(!browser.includes('Starting structures'), 'no Starting structures on templates page')
  assert.ok(browser.includes('Use this template'), 'button says Use this template')
  assert.ok(
    browser.includes('A template is only a preloaded structure to build from — not a finished agent'),
    'honest framing kept',
  )
  const landing = read('src/app/page.tsx')
  assert.ok(landing.includes('Start from a template'), 'landing says template')
  assert.ok(!landing.includes('Start from a structure'), 'landing rename reverted')
})

test('prompt: design logic, named steps, specific instructions', async () => {
  const prompt = GENERATE_MAKER_SYSTEM_PROMPT
  assert.ok(prompt.includes('DESIGN LOGIC'), 'design-logic block present')
  assert.ok(prompt.includes('one llm step per distinct job'), 'one step per job')
  assert.ok(prompt.includes('never crush'), 'no crushing multi-job requests')
  assert.ok(prompt.includes('different requests must produce visibly different'), 'different agents per request')
  assert.ok(prompt.includes('Size follows complexity'), 'node count by complexity')
  assert.ok(prompt.includes('a rag node only when'), 'rag only for files/knowledge')
  assert.ok(prompt.includes('only for a service or URL the user actually named'), 'outside steps only when named')
  assert.ok(prompt.includes('naming THIS step'), 'steps named for their job')
  assert.ok(!prompt.includes('Omit name and description'), 'old omit-name rule gone')
  assert.ok(!prompt.includes('under 12 words'), 'old 12-word cap gone')
  assert.ok(!prompt.includes('Do not add a step the user did not ask for'), 'old exact-steps rule gone')
})

async function postGenerate(prompt) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, documentIds: [] } }),
  )
  return readJson(res)
}

function design(name, role, workflow) {
  return JSON.stringify({
    name, role, greeting: `Hello, I am ${name}.`, tone: 'warm',
    systemPrompt: `You are ${name}. Do the job described, in plain words.`,
    assumptions: [], workflow,
  })
}

test('design: three prompts, three genuinely different prompt-shaped agents', async () => {
  // Support with files: greet/classify/rag/answer logic.
  llmFake.__setText(design('Company Support Agent', 'custom', {
    nodes: [
      { id: 't', name: 'Receive Question', type: 'trigger' },
      { id: 'g', name: 'Greet Customer', type: 'llm', config: { role: 'greet', systemPrompt: 'Greet the customer warmly once at the start.' } },
      { id: 's', name: 'Suggest Questions', type: 'llm', config: { role: 'suggest', systemPrompt: 'Suggest common questions from the company files.' } },
      { id: 'c', name: 'Classify Question', type: 'llm', config: { role: 'classify', systemPrompt: 'Classify the support request. Reply with exactly these three lines and nothing else: CATEGORY: <one of: billing, refunds, free trials, pricing/subscription plans, company policies, account/subscription issues, general product questions, technical support, other/unknown> KB_NEEDED: yes|no QUERY: <search query>' } },
      { id: 'cond', name: 'Route Billing', type: 'condition', config: { condition: { field: 'state', operator: 'contains', value: 'CATEGORY: billing' }, route: 'A' } },
      { id: 'r', name: 'Search Company Files', type: 'rag', config: { topK: 3 } },
      { id: 'a', name: 'Answer With Sources', type: 'llm', config: { role: 'answer', systemPrompt: 'Answer from the company files only, citing sources.' } },
      { id: 'cl', name: 'Handle Off-Topic', type: 'llm', config: { systemPrompt: 'Say plainly this is outside company support.' } },
      { id: 'o', name: 'Return Answer', type: 'output' },
    ],
    edges: [['t', 'g'], ['g', 's'], ['s', 'c'], ['c', 'cond'], ['cond', 'r'], ['cond', 'cl'], ['r', 'a'], ['a', 'o'], ['cl', 'o']],
  }))
  const support = await postGenerate(
    'Create a customer support agent that answers questions from our company files about refunds and billing',
  )
  assert.strictEqual(support.source, 'ai', JSON.stringify(support))
  assert.ok(support.workflow.nodes.some((n) => n.type === 'rag'), 'support reads files')
  assert.ok(support.workflow.nodes.some((n) => n.name === 'Search Company Files'), 'step names kept')

  // Email: summarise → sort → draft. No rag, no greet.
  llmFake.__setText(design('Inbox Helper Agent', 'writer', {
    nodes: [
      { id: 't', name: 'Receive Emails', type: 'trigger' },
      { id: 's', name: 'Summarise Each Email', type: 'llm', config: { systemPrompt: 'Summarise each email in two plain lines.' } },
      { id: 'u', name: 'Sort By Urgency', type: 'llm', config: { systemPrompt: 'Rank the summaries from most to least urgent.' } },
      { id: 'd', name: 'Draft Replies', type: 'llm', config: { systemPrompt: 'Draft a short polite reply for each urgent email.' } },
      { id: 'o', name: 'Return Inbox Brief', type: 'output' },
    ],
    edges: [['t', 's'], ['s', 'u'], ['u', 'd'], ['d', 'o']],
  }))
  const email = await postGenerate('Summarise my emails, sort them by urgency, and draft a reply for each important one')
  assert.strictEqual(email.source, 'ai', JSON.stringify(email))
  assert.ok(!email.workflow.nodes.some((n) => n.type === 'rag'), 'email agent reads no files')
  assert.ok(!email.workflow.nodes.some((n) => n.config?.role === 'greet'), 'email agent has no greet')
  assert.deepStrictEqual(
    email.workflow.nodes.map((n) => n.name),
    ['Receive Emails', 'Summarise Each Email', 'Sort By Urgency', 'Draft Replies', 'Return Inbox Brief'],
  )

  // Research/report: plan → gather → compare → write → check.
  llmFake.__setText(design('Market Research Agent', 'researcher', {
    nodes: [
      { id: 't', name: 'Receive Topic', type: 'trigger' },
      { id: 'p', name: 'Plan Research Questions', type: 'llm', config: { systemPrompt: 'Break the topic into five research questions.' } },
      { id: 'g', name: 'Gather Findings', type: 'llm', config: { systemPrompt: 'Collect the key facts for each question.' } },
      { id: 'c', name: 'Compare Options', type: 'llm', config: { systemPrompt: 'Compare the options on price, features and risk.' } },
      { id: 'w', name: 'Write Report', type: 'llm', config: { systemPrompt: 'Write a clear report with headings and a verdict.' } },
      { id: 'k', name: 'Check Claims', type: 'llm', config: { systemPrompt: 'Flag any claim in the report that is unsupported.' } },
      { id: 'o', name: 'Return Report', type: 'output' },
    ],
    edges: [['t', 'p'], ['p', 'g'], ['g', 'c'], ['c', 'w'], ['w', 'k'], ['k', 'o']],
  }))
  const research = await postGenerate(
    'Research a market topic for me, compare the main options, and write a report I can send to my team',
  )
  assert.strictEqual(research.source, 'ai', JSON.stringify(research))
  assert.ok(!research.workflow.nodes.some((n) => n.type === 'rag'), 'research agent reads no files')
  assert.ok(research.workflow.nodes.some((n) => n.name === 'Compare Options'), 'research-shaped steps')

  const shapes = [support, email, research].map((b) => b.workflow.nodes.map((n) => n.name).join('|'))
  assert.strictEqual(new Set(shapes).size, 3, 'three visibly different agents')
})

test('quality: weak single-step design earns one critique retry, better wins', async () => {
  const weak = design('Inbox Helper Agent', 'writer', {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger' },
      { id: 'l', name: 'Llm', type: 'llm', config: { systemPrompt: 'Answer the user.' } },
      { id: 'o', name: 'Return', type: 'output' },
    ],
    edges: [['t', 'l'], ['l', 'o']],
  })
  const proper = design('Inbox Helper Agent', 'writer', {
    nodes: [
      { id: 't', name: 'Receive Emails', type: 'trigger' },
      { id: 's', name: 'Summarise Each Email', type: 'llm', config: { systemPrompt: 'Summarise each email in two plain lines.' } },
      { id: 'u', name: 'Sort By Urgency', type: 'llm', config: { systemPrompt: 'Rank the summaries from most to least urgent.' } },
      { id: 'd', name: 'Draft Replies', type: 'llm', config: { systemPrompt: 'Draft a short polite reply for each urgent email.' } },
      { id: 'o', name: 'Return Inbox Brief', type: 'output' },
    ],
    edges: [['t', 's'], ['s', 'u'], ['u', 'd'], ['d', 'o']],
  })
  llmFake.__setTextQueue([weak, proper])
  const body = await postGenerate('Summarise my emails, sort them by urgency, and draft a reply for each important one')
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.strictEqual(body.workflow.nodes.length, 5, 'proper multi-step design won')
  assert.ok(body.workflow.nodes.some((n) => n.name === 'Sort By Urgency'))
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 2, 'exactly one critique retry')
  assert.ok(String(calls[1].prompt).includes('too weak'), 'retry names the weakness')
  assert.ok(String(calls[1].prompt).includes('one llm step per job'), 'retry demands proper logic')
})

test('quality: simple prompt with one proper step is not weak', async () => {
  const quality = assessDesignQuality('Write a haiku about rain', {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {} },
      { id: 'l', name: 'Write Haiku', type: 'llm', description: '', config: { systemPrompt: 'Write a haiku about rain falling on a tin roof.' } },
      { id: 'o', name: 'Return', type: 'output', description: '', config: {} },
    ],
    edges: [],
  })
  assert.strictEqual(quality.weak, false, JSON.stringify(quality))
})
