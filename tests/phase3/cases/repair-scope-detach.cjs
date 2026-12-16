/**
 * 2026-12-16 live bugs (Zohaib):
 * 1. Support agent missing a "greet" step fell back to practice version.
 *    Repair-first: insert missing steps, keep the AI agent.
 * 2. Agent file access must be scoped to selected files only; no
 *    selection = no files, never the whole library.
 * 3. Detach != delete (UI-level; covered here by source checks that the
 *    sandbox/builder panels issue no DELETE).
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, assert } = require('../harness.cjs')
const {
  repairGeneratedWorkflow,
  validateGeneratedWorkflow,
  validateSupportShape,
} = require('@/lib/workflow/generate')
const { validateMakerDesign } = require('@/lib/workflow/designValidation')

const SUPPORT_PROMPT =
  'Create a customer support agent that reads uploaded documents, works out what the customer wants, ' +
  'looks in your files for the answer, and drafts a personal reply.'

function workflowWithoutGreet() {
  return {
    name: 'Company Support',
    description: '',
    nodes: [
      { id: 't', name: 'Start', type: 'trigger', description: '', config: {} },
      { id: 'ask', name: 'Reply', type: 'llm', description: '', config: { systemPrompt: 'Answer the customer.' } },
      { id: 'out', name: 'Return', type: 'output', description: '', config: {} },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'ask' },
      { id: 'e2', source: 'ask', target: 'out' },
    ],
  }
}

test('repair: support workflow without greet is repaired, not discarded', async () => {
  const broken = workflowWithoutGreet()
  assert.ok(validateSupportShape(broken), 'precondition: shape gate would have rejected it')
  const { workflow, repairs } = repairGeneratedWorkflow(broken, SUPPORT_PROMPT, [])
  const roles = workflow.nodes.filter((n) => n.type === 'llm').map((n) => n.config.role)
  assert.ok(roles.includes('greet'), `greet inserted, roles=${roles}`)
  assert.ok(roles.includes('suggest'), 'suggest inserted')
  assert.ok(roles.includes('classify'), 'classify inserted')
  assert.ok(workflow.nodes.some((n) => n.type === 'rag'), 'rag inserted')
  assert.ok(workflow.nodes.some((n) => n.type === 'condition'), 'category routing inserted')
  assert.strictEqual(validateGeneratedWorkflow(workflow, SUPPORT_PROMPT, []), null)
  assert.ok(repairs.length > 0, 'repairs named')
  // Input not mutated.
  assert.strictEqual(broken.nodes.length, 3)
})

test('repair: hallucinated document id is stripped, agent kept', async () => {
  const wf = workflowWithoutGreet()
  wf.nodes.splice(1, 0, {
    id: 'rag', name: 'Files', type: 'rag', description: '',
    config: { topK: 3, documentId: 'not-my-doc', documentIds: ['not-my-doc', 'mine'] },
  })
  wf.edges = [
    { id: 'e1', source: 't', target: 'rag' },
    { id: 'e2', source: 'rag', target: 'ask' },
    { id: 'e3', source: 'ask', target: 'out' },
  ]
  const { workflow } = repairGeneratedWorkflow(wf, 'Answer questions from my documents', ['mine'])
  const rag = workflow.nodes.find((n) => n.type === 'rag')
  assert.strictEqual(rag.config.documentId, undefined)
  assert.deepStrictEqual(rag.config.documentIds, ['mine'])
  assert.strictEqual(validateGeneratedWorkflow(workflow, 'Answer questions from my documents', ['mine']), null)
})

test('design: wrong role for support is repaired to custom, not rejected', async () => {
  const result = validateMakerDesign({
    name: 'Company Support Helper',
    role: 'writer',
    greeting: 'Hello, how can I help?',
    tone: 'warm',
    systemPrompt: 'You are a customer support agent answering customer questions from the knowledge base.',
    assumptions: [],
    workflow: workflowWithoutGreet(),
  })
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
  assert.strictEqual(result.design.role, 'custom')
})

test('detach: sandbox and builder files panel issue no DELETE', async () => {
  const root = path.join(__dirname, '..', '..', '..')
  const sandbox = fs.readFileSync(path.join(root, 'src/app/testing-sandbox/page.tsx'), 'utf8')
  assert.ok(!sandbox.includes("method: 'DELETE'"), 'sandbox must not delete files')
  assert.ok(sandbox.includes('Remove files from this test'), 'sandbox detach label present')
  const panel = fs.readFileSync(path.join(root, 'src/components/builder/FilesPanel.tsx'), 'utf8')
  assert.ok(!panel.includes('method: "DELETE"'), 'builder panel must not delete files')
  assert.ok(panel.includes('onDetachDocument'), 'builder panel detaches via callback')
  const filesSection = fs.readFileSync(path.join(root, 'src/app/dashboard/rag/page.tsx'), 'utf8')
  assert.ok(filesSection.includes('method: "DELETE"'), 'Files section keeps the one true delete')
})

// ─── Bug 4: same canned nodes every time ──────────────────────────────
const { req, readJson } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const generate = require('@/app/api/agents/generate/handler')

async function postGenerate(prompt) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, documentIds: [] } }),
  )
  return readJson(res)
}

function design(name, workflow) {
  return JSON.stringify({
    name, role: 'custom', greeting: 'Hello!', tone: 'warm',
    systemPrompt: `You are ${name}.`, assumptions: [], workflow,
  })
}

test('bug4: two different AI designs produce two different node sets', async () => {
  llmFake.__setText(design('Email Summariser', {
    nodes: [
      { id: 't', type: 'trigger' },
      { id: 's', type: 'llm', config: { systemPrompt: 'Summarise the email.' } },
      { id: 'o', type: 'output' },
    ],
    edges: [['t', 's'], ['s', 'o']],
  }))
  const email = await postGenerate('Summarise my emails and draft replies')
  assert.strictEqual(email.source, 'ai', JSON.stringify(email))

  llmFake.__setText(design('Company Support', {
    nodes: [
      { id: 't', type: 'trigger' },
      { id: 'l', type: 'llm', config: { systemPrompt: 'Answer the customer.' } },
      { id: 'o', type: 'output' },
    ],
    edges: [['t', 'l'], ['l', 'o']],
  }))
  const support = await postGenerate(SUPPORT_PROMPT)
  assert.strictEqual(support.source, 'ai', JSON.stringify(support))

  const emailTypes = email.workflow.nodes.map((n) => n.type).join(',')
  const supportTypes = support.workflow.nodes.map((n) => n.type).join(',')
  assert.notStrictEqual(emailTypes, supportTypes, 'node sets must differ per request')
  assert.ok(!email.workflow.nodes.some((n) => n.config?.role === 'greet'), 'email agent has no greet step')
  assert.ok(support.workflow.nodes.some((n) => n.config?.role === 'greet'), 'support agent has greet step')
})

test('bug4: practice fallback samples differ per prompt and are labelled sample', async () => {
  llmFake.__setOk(false)
  const email = await postGenerate('Summarise my emails and draft replies')
  const support = await postGenerate(SUPPORT_PROMPT)
  const chat = await postGenerate('Make a helper that chats with visitors')
  for (const body of [email, support, chat]) {
    assert.strictEqual(body.source, 'template', JSON.stringify(body))
    assert.ok(String(body.workflow.name).startsWith('Sample:'), `labelled sample: ${body.workflow.name}`)
  }
  const names = new Set([email.workflow.name, support.workflow.name, chat.workflow.name])
  assert.strictEqual(names.size, 3, `different samples per prompt: ${[...names]}`)
  assert.ok(support.workflow.nodes.length > email.workflow.nodes.length, 'support sample is the big shape only for support')
})
