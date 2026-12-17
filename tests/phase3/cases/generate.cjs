/**
 * AI-generate contract tests (H11 / GAP-3).
 *
 * Fixed behaviour under test:
 * - The generation call asks for GENERATE_MAX_TOKENS (1024), not 1200, so
 *   the full agent design (name, role, greeting, tone, systemPrompt,
 *   assumptions, workflow) fits inside the token budget the skill call
 *   needs (Job 4, Lane A decision: Gemini designs run 176–680 tokens).
 * - The system prompt requires a `rag` node for document questions, and
 *   the generate-time validation enforces it: an AI workflow without a
 *   rag node for a document question falls back to the template with the
 *   reason as warning — it never ships as source 'ai'.
 * - The compact schema (short ids, edges as [source, target] pairs) is
 *   expanded into the full node/edge shape before it is returned.
 * - The honest template fallback is unchanged: provider failure and
 *   unparseable AI output still return source 'template' with a reason.
 * - Fidelity (R3.2/R3.3): every response carries a deterministic fidelity
 *   report; a fidelity failure retries generate once with the missing
 *   steps named (2 model calls), then returns the best workflow with an
 *   honest warning naming the missing/extra steps; the template warning
 *   names dropped/added steps from the same fidelity function.
 * - File scoping (R2.2/R5.1): a verified `documentIds` entry lands on the
 *   generated rag node's `config.documentId`; an unknown id is dropped
 *   and named in the response, never emitted as a dangling reference.
 */
'use strict'

const { ObjectId } = require('mongodb')
const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const generate = require('@/app/api/agents/generate/handler')
const { isDocumentQuestion, expandCompactWorkflow, GENERATE_MAX_TOKENS } = require('@/lib/workflow/generate')

const DOC_PROMPT = 'Answer questions from my uploaded documents about our refund policy.'
// Job 4 (M3): the generate path now expects a full design object, not a
// bare workflow — every LLM fixture below wraps its workflow in a valid
// design. The identities are deliberately plain (no document-promise
// phrases in the DOC design's systemPrompt/greeting, so the same design
// stays valid for the no-rag workflow too) and the role is 'researcher'
// so the rag node is kept by pruning on the document prompt.
const DOC_DESIGN = {
  name: 'Refund Policy Agent',
  role: 'researcher',
  greeting: "Hello! I'm Refund Policy Agent, ready to answer your questions.",
  tone: 'helpful and precise',
  systemPrompt:
    'You are Refund Policy Agent, a researcher. Answer questions about the refund policy clearly and helpfully.',
  assumptions: [],
}
const INBOX_DESIGN = {
  name: 'Inbox Reply Agent',
  role: 'custom',
  greeting: "Hello! I'm Inbox Reply Agent, ready to draft your replies.",
  tone: 'professional and careful',
  systemPrompt:
    'You are Inbox Reply Agent, a custom agent. Watch the support inbox, read the attached help files, draft replies, and send them after a person checks them.',
  assumptions: [],
}
const ODD_DESIGN = {
  name: 'Odd Task Agent',
  role: 'custom',
  greeting: "Hello! I'm Odd Task Agent, ready to help with something odd.",
  tone: 'playful and direct',
  systemPrompt: 'You are Odd Task Agent, a custom agent. Do something odd as requested.',
  assumptions: [],
}
/** Wrap a compact workflow in a design object, as the model now returns. */
function asDesign(design, workflow) {
  return JSON.stringify({ ...design, workflow })
}
const DOC_WORKFLOW_COMPACT = asDesign(DOC_DESIGN, {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'r', type: 'rag', config: { topK: 3 } },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Answer only from retrieved context.' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'r'], ['r', 'l'], ['l', 'o']],
})
const DOC_WORKFLOW_NO_RAG = asDesign(DOC_DESIGN, {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Answer the question.' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'l'], ['l', 'o']],
})

async function postGenerate(prompt, extraBody) {
  jwtFake.__setToken('tok-user-a')
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

async function postGenerateGuest(prompt, extraBody) {
  jwtFake.__setToken(null)
  const res = await generate.POST(
    req('http://localhost:3000/api/agents/generate', { body: { prompt, ...(extraBody ?? {}) } }),
  )
  return { res, body: await readJson(res) }
}

test('generate: asks for the 1024-token budget and the rag rule', async () => {
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { res, body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const call = llmFake.__calls()[0]
  assert.strictEqual(call.maxTokens, GENERATE_MAX_TOKENS, JSON.stringify(call))
  assert.strictEqual(call.maxTokens, 1024, JSON.stringify(call))
  assert.ok(call.system.includes('DOCUMENT RULE'), 'system prompt lacks the rag requirement')
  assert.ok(call.system.includes('rag'), 'system prompt never mentions rag')
})

test('generate: compact AI workflow with rag ships as source ai, expanded', async () => {
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const types = body.workflow.nodes.map((n) => n.type)
  assert.deepStrictEqual(types, ['trigger', 'rag', 'llm', 'output'])
  // Expansion filled in names and turned edge pairs into edge objects.
  assert.strictEqual(body.workflow.nodes[1].name, 'Rag')
  assert.deepStrictEqual(
    body.workflow.edges.map((e) => [e.source, e.target]),
    [['t', 'r'], ['r', 'l'], ['l', 'o']],
  )
  assert.ok(body.workflow.edges.every((e) => typeof e.id === 'string' && e.id.length > 0))
  assert.strictEqual(body.workflow.nodes[1].config.topK, 3)
})

test('generate: document question without a rag node is repaired and ships as ai', async () => {
  // Repair-first (2026-12-16): insert the your-files step, keep the AI agent.
  llmFake.__setText(DOC_WORKFLOW_NO_RAG)
  const { body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.ok(String(body.warning).includes('your-files step'), JSON.stringify(body))
  assert.ok(body.workflow.nodes.some((n) => n.type === 'rag'), JSON.stringify(body.workflow.nodes))
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.deepStrictEqual(rag.config.documentIds, [], 'no files selected = no file access')
})

test('generate: non-document prompt without a rag node still ships as ai', async () => {
  llmFake.__setText(DOC_WORKFLOW_NO_RAG)
  const { body } = await postGenerate('Greet the user warmly and chat with them.')
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
})

test('generate: unknown node type falls back to template with the reason', async () => {
  llmFake.__setText(
    asDesign(ODD_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'x', type: 'teleport' },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'x'], ['x', 'o']],
    }),
  )
  const { body } = await postGenerate('Do something odd.')
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.ok(String(body.warning).includes('unknown type'), JSON.stringify(body))
})

test('generate: dangling edge falls back to template with the reason', async () => {
  llmFake.__setText(
    asDesign(ODD_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'ghost']],
    }),
  )
  const { body } = await postGenerate('Do something odd.')
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.ok(String(body.warning).includes('missing node'), JSON.stringify(body))
})

test('generate: provider failure still falls back honestly to template', async () => {
  llmFake.__setOk(false)
  const { body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.ok(String(body.warning).includes('API key is not configured'), JSON.stringify(body))
})

test('generate: unparseable AI output falls back to template', async () => {
  llmFake.__setText('{"workflow": {"nodes": [{"id": "t", "type": "trig')
  const { body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.strictEqual(body.warning, 'invalid response payload')
})

test('generate: isDocumentQuestion matches document prompts only', async () => {
  assert.strictEqual(isDocumentQuestion('Answer questions from my uploaded documents'), true)
  assert.strictEqual(isDocumentQuestion('What does the employee manual say about leave?'), true)
  assert.strictEqual(isDocumentQuestion('Search the knowledge base for the refund policy'), true)
  assert.strictEqual(isDocumentQuestion('Greet the user warmly and chat with them.'), false)
  assert.strictEqual(isDocumentQuestion('Send an email when a message says urgent'), false)
})

test('generate: expandCompactWorkflow accepts the old verbose shape too', async () => {
  const expanded = expandCompactWorkflow({
    workflow: {
      name: 'Verbose',
      nodes: [
        { id: 'node_1', name: 'Start', type: 'trigger', description: 'Go.', config: {} },
        { id: 'node_2', name: 'Answer', type: 'llm', description: 'Answer.', config: { systemPrompt: 'Answer.' } },
        { id: 'node_3', name: 'End', type: 'output', description: 'Done.', config: {} },
      ],
      edges: [
        { id: 'edge_1', source: 'node_1', target: 'node_2' },
        { id: 'edge_2', source: 'node_2', target: 'node_3' },
      ],
    },
  })
  assert.ok(!('error' in expanded), JSON.stringify(expanded))
  assert.strictEqual(expanded.workflow.nodes[0].name, 'Start')
  assert.strictEqual(expanded.workflow.edges[0].id, 'edge_1')
})

// ─── Fidelity (R3.2 / R3.3) ───────────────────────────────────────────────

const R0A_PROMPT =
  'Build an agent that watches our support inbox, reads the attached help files for the answer, drafts a reply, asks a person to check it before sending, and then sends it.'
const R0A_WORKFLOW_NO_CHECK = asDesign(INBOX_DESIGN, {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'r', type: 'rag', config: { topK: 3 } },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Draft a reply.' } },
    { id: 'a', type: 'api', config: { url: 'https://example.com/send' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'r'], ['r', 'l'], ['l', 'a'], ['a', 'o']],
})

test('generate: AI response carries a fidelity report with no gaps when all steps present', async () => {
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  assert.deepStrictEqual(body.fidelity.requested, ['trigger', 'llm', 'rag', 'output'])
  assert.deepStrictEqual(body.fidelity.present, ['trigger', 'rag', 'llm', 'output'])
  assert.deepStrictEqual(body.fidelity.missing, [])
  assert.deepStrictEqual(body.fidelity.extra, [])
  assert.strictEqual(body.warning, undefined, JSON.stringify(body))
})

test('generate: fidelity failure retries once with the missing steps named, then warns honestly', async () => {
  llmFake.__setText(R0A_WORKFLOW_NO_CHECK)
  const { body } = await postGenerate(R0A_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  // Exactly two model calls: the first attempt plus the one retry.
  assert.strictEqual(llmFake.__calls().length, 2, JSON.stringify(llmFake.__calls().map((c) => c.prompt)))
  assert.ok(
    llmFake.__calls()[1].prompt.includes('missing these requested steps: condition'),
    JSON.stringify(llmFake.__calls()[1]),
  )
  assert.deepStrictEqual(body.fidelity.missing, ['condition'])
  assert.deepStrictEqual(body.fidelity.extra, [])
  assert.ok(String(body.warning).includes('Dropped requested steps: condition.'), JSON.stringify(body))
})

test('generate: template warning names dropped and added steps from the fidelity report', async () => {
  llmFake.__setOk(false)
  const { body } = await postGenerate('Check each request and send an email when it is urgent.')
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.strictEqual(body._mock, true)
  assert.deepStrictEqual(body.fidelity.requested, ['trigger', 'condition', 'api', 'output'])
  // A5 (Lane B): the support-email template no longer ships an api node,
  // so the api step is missing from the template workflow too.
  // D6 (Job 2): the template is now the full support shape with a
  // condition chain, so 'condition' is present and only 'api' is missing.
  // Bug 4 (2026-12-16): an email prompt gets the email sample, not the
  // support shape — condition and api are both missing from it.
  assert.deepStrictEqual(body.fidelity.missing, ['condition', 'api'])
  assert.deepStrictEqual(body.fidelity.extra, ['llm'])
  assert.ok(String(body.warning).includes('Dropped requested steps: condition, api.'), JSON.stringify(body))
  assert.ok(String(body.warning).includes('Added steps not requested: llm.'), JSON.stringify(body))
})

test('generate: template response also carries a fidelity report', async () => {
  llmFake.__setOk(false)
  const { body } = await postGenerate('Do something odd.')
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  assert.deepStrictEqual(body.fidelity.requested, ['trigger', 'output'])
  // Bug 4: no keyword match gets the small chat sample, not support/faq.
  assert.deepStrictEqual(body.fidelity.extra, ['llm'])
  assert.ok(String(body.warning).includes('Added steps not requested: llm.'), JSON.stringify(body))
})

// ─── File scoping (R2.2 / R5.1) ───────────────────────────────────────────

const DOC_ID = 'cccccccccccccccccccccccc'
const DOC_B_ID = 'eeeeeeeeeeeeeeeeeeeeeeee'
const UNKNOWN_DOC_ID = 'dddddddddddddddddddddddd'

async function seedDocument(id, userId) {
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: new ObjectId(id),
    userId,
    name: 'Help.pdf',
    source: { type: 'file', filename: 'Help.pdf' },
    preview: 'Help...',
    createdAt: new Date(),
  })
}

test('generate: verified documentId lands on the rag node config', async () => {
  await seedDocument(DOC_ID, jwtFake.USER_A_ID)
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerate(DOC_PROMPT, { documentIds: [DOC_ID] })
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.strictEqual(rag.config.documentId, DOC_ID, JSON.stringify(body.workflow.nodes))
  assert.deepStrictEqual(rag.config.documentIds, [DOC_ID])
  assert.deepStrictEqual(body.documents, { scoped: [DOC_ID], missing: [] })
  assert.strictEqual(body.warning, undefined, JSON.stringify(body))
})

test('generate: all verified selected documents are scoped on the rag node', async () => {
  await seedDocument(DOC_ID, jwtFake.USER_A_ID)
  await seedDocument(DOC_B_ID, jwtFake.USER_A_ID)
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerate(DOC_PROMPT, { documentIds: [DOC_ID, DOC_B_ID] })
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.deepStrictEqual(rag.config.documentIds, [DOC_ID, DOC_B_ID])
  assert.deepStrictEqual(body.documents, { scoped: [DOC_ID, DOC_B_ID], missing: [] })
})

test('generate: an explicit empty selection stays scoped to no documents', async () => {
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerate(DOC_PROMPT, { documentIds: [] })
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.deepStrictEqual(rag.config.documentIds, [])
  assert.strictEqual(rag.config.documentId, undefined)
})

test('generate: a rag node with no model config ships with no stamped topK (inherits workspace)', async () => {
  llmFake.__setText(
    asDesign(DOC_DESIGN, {
      nodes: [
        { id: 't', type: 'trigger' },
        { id: 'r', type: 'rag' },
        { id: 'l', type: 'llm', config: { systemPrompt: 'Answer only from retrieved context.' } },
        { id: 'o', type: 'output' },
      ],
      edges: [['t', 'r'], ['r', 'l'], ['l', 'o']],
    }),
  )
  const { body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.strictEqual(rag.config.topK, undefined, JSON.stringify(rag))
})

test('generate: unknown documentId is dropped and named, never emitted', async () => {
  await seedDocument(DOC_ID, jwtFake.USER_A_ID)
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerate(DOC_PROMPT, { documentIds: [DOC_ID, UNKNOWN_DOC_ID] })
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.strictEqual(rag.config.documentId, DOC_ID, JSON.stringify(body.workflow.nodes))
  assert.deepStrictEqual(body.documents, { scoped: [DOC_ID], missing: [UNKNOWN_DOC_ID] })
  assert.ok(String(body.warning).includes(UNKNOWN_DOC_ID), JSON.stringify(body))
  assert.ok(!JSON.stringify(body.workflow).includes(UNKNOWN_DOC_ID), 'dangling document id in workflow')
})

test('generate: a document owned by another user is not scoped', async () => {
  await seedDocument(DOC_ID, jwtFake.USER_B_ID)
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerate(DOC_PROMPT, { documentIds: [DOC_ID] })
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.strictEqual(rag.config.documentId, undefined, JSON.stringify(body.workflow.nodes))
  assert.deepStrictEqual(body.documents, { scoped: [], missing: [DOC_ID] })
})

test('generate: guest documentIds are never scoped', async () => {
  llmFake.__setText(DOC_WORKFLOW_COMPACT)
  const { body } = await postGenerateGuest(DOC_PROMPT, { documentIds: [DOC_ID] })
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  const rag = body.workflow.nodes.find((n) => n.type === 'rag')
  assert.strictEqual(rag.config.documentId, undefined, JSON.stringify(body.workflow.nodes))
  assert.deepStrictEqual(body.documents, { scoped: [], missing: [DOC_ID] })
  assert.ok(String(body.warning).includes(DOC_ID), JSON.stringify(body))
})

// ─── Placeholder api URLs (FP2 / F1) + parse-error retry (FP3 / F2) ─────

const R0A_WORKFLOW_FULL_PLACEHOLDER_URL = asDesign(INBOX_DESIGN, {
  nodes: [
    { id: 't', type: 'trigger' },
    { id: 'r', type: 'rag', config: { topK: 3 } },
    { id: 'l', type: 'llm', config: { systemPrompt: 'Draft a reply.' } },
    { id: 'c', type: 'condition', config: { condition: { field: 'state', operator: 'contains', value: 'ok' } } },
    { id: 'a', type: 'api', config: { url: 'https://api.example.com/send-email' } },
    { id: 'o', type: 'output' },
  ],
  edges: [['t', 'r'], ['r', 'l'], ['l', 'c'], ['c', 'a'], ['a', 'o']],
})

test('generate: invented example.com api URL is dropped, step re-wired, URL named', async () => {
  llmFake.__setText(R0A_WORKFLOW_FULL_PLACEHOLDER_URL)
  const { body } = await postGenerate(R0A_PROMPT)
  assert.strictEqual(body.source, 'ai', JSON.stringify(body))
  // A7 (Lane E): a placeholder-URL api step is DROPPED, not kept with an
  // empty URL — the edges re-wire around it (condition → output) and the
  // AI success is not turned into a template fallback.
  const api = body.workflow.nodes.find((n) => n.type === 'api')
  assert.strictEqual(api, undefined, JSON.stringify(body.workflow.nodes))
  assert.deepStrictEqual(
    body.workflow.edges.map((e) => [e.source, e.target]),
    [['t', 'r'], ['r', 'l'], ['l', 'c'], ['c', 'o']],
    JSON.stringify(body.workflow.edges),
  )
  // Fidelity is the pre-prune report: the api step was present when the
  // workflow was produced, so nothing is missing.
  assert.deepStrictEqual(body.fidelity.missing, [])
  assert.ok(
    String(body.warning).includes('https://api.example.com/send-email'),
    JSON.stringify(body),
  )
  assert.ok(String(body.warning).includes('Placeholder URL removed'), JSON.stringify(body))
  assert.ok(
    String(body.warning).includes('Removed a step that did not fit this agent: "Api" (api)'),
    JSON.stringify(body),
  )
  assert.strictEqual(llmFake.__calls().length, 1, 'a clean AI workflow takes exactly one model call')
})

test('generate: unparseable AI output is retried once, then still falls back honestly', async () => {
  llmFake.__setText('{"workflow": {"nodes": [{"id": "t", "type": "trig')
  const { body } = await postGenerate(DOC_PROMPT)
  assert.strictEqual(body.source, 'template', JSON.stringify(body))
  // The parse-error retry: the same unparseable output fails twice, so
  // the honest template fallback is the answer — after 2 model calls,
  // not 1, and with the reason still named.
  assert.strictEqual(llmFake.__calls().length, 2, JSON.stringify(llmFake.__calls().map((c) => c.prompt)))
  assert.strictEqual(body.warning, 'invalid response payload')
  // No api node in any response carries a placeholder URL.
  for (const node of body.workflow.nodes) {
    if (node.type !== 'api') continue
    assert.ok(!String(node.config?.url ?? '').includes('example.com'), JSON.stringify(node))
  }
})

/**
 * Create-page unification tests (Lane C: R2.1/R2.3/R2.4, R3.4, R3.5).
 *
 * The create page is a React page — its behaviour only exists when Next
 * renders it — so, like welcome.cjs, these tests boot the REAL production
 * server (`next start` on a scratch port, default 3592) and fetch the real
 * page over HTTP as a guest. The dashboard layout SSR-renders only a
 * "Loading…" shell (it waits for its client /api/auth/me check), so the
 * page's copy and wiring are asserted in the shipped JS chunks, exactly
 * the way welcome.cjs proves the dashboard's "Welcome guide" link.
 *
 * Server selection, in order:
 *   1. AGENTFLOW_CREATE_TEST_URL (or AGENTFLOW_WELCOME_TEST_URL) — an
 *      already-running server. Nothing is spawned or stopped.
 *   2. Otherwise build if `.next/BUILD_ID` is missing and spawn
 *      `next start -H 127.0.0.1 -p $AGENTFLOW_CREATE_TEST_PORT`
 *      (default 3592). The last test stops the server again.
 *
 * What is NOT covered here, honestly: clicking Upload / Build in a
 * browser, the sessionStorage BYOK key, and the live ingest round-trip
 * (signed-in upload → documentId → generate with documentIds) — those
 * need a browser + a signed-in session and are the gate lane's live
 * proof, not this HTTP test. Do not fake browser behaviour here.
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const CREATE_REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const CREATE_NEXT_BIN = path.join(CREATE_REPO_ROOT, 'node_modules', '.bin', 'next')
const CREATE_BUILD_ID = path.join(CREATE_REPO_ROOT, '.next', 'BUILD_ID')
const CREATE_PORT = process.env.AGENTFLOW_CREATE_TEST_PORT || '3592'
const CREATE_EXTERNAL_URL = ((process.env.AGENTFLOW_CREATE_TEST_URL || process.env.AGENTFLOW_WELCOME_TEST_URL) || '').replace(/\/$/, '')

let createServerChild = null
let createServerBase = null

function createSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createRunCommand(argv, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    const lines = []
    const collect = (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) lines.push(line)
        if (lines.length > 200) lines.shift()
      }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(lines)
      else reject(new Error(`${argv.join(' ')} exited ${code}\n${lines.slice(-40).join('\n')}`))
    })
  })
}

async function createEnsureBuild() {
  if (fs.existsSync(CREATE_BUILD_ID)) return
  const tmpDir = path.join(CREATE_REPO_ROOT, '.tmp-create-build')
  fs.mkdirSync(tmpDir, { recursive: true })
  try {
    console.log('    (create) no .next build found — running `next build` first')
    await createRunCommand([process.execPath, CREATE_NEXT_BIN, 'build'], {
      cwd: CREATE_REPO_ROOT,
      env: { ...process.env, TMPDIR: tmpDir, NEXT_TELEMETRY_DISABLED: '1' },
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  assert.ok(fs.existsSync(CREATE_BUILD_ID), 'next build finished but .next/BUILD_ID is still missing')
}

async function createEnsureServer() {
  if (createServerBase) return createServerBase
  if (CREATE_EXTERNAL_URL) {
    createServerBase = CREATE_EXTERNAL_URL
    return createServerBase
  }
  await createEnsureBuild()
  createServerBase = `http://127.0.0.1:${CREATE_PORT}`
  const child = spawn(process.execPath, [CREATE_NEXT_BIN, 'start', '-H', '127.0.0.1', '-p', CREATE_PORT], {
    cwd: CREATE_REPO_ROOT,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  createServerChild = child
  const lines = []
  const collect = (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim()) lines.push(line)
      if (lines.length > 100) lines.shift()
    }
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  const deadline = Date.now() + 120000
  for (;;) {
    try {
      const res = await fetch(`${createServerBase}/dashboard/agents/create`, { redirect: 'manual' })
      await res.text()
      return createServerBase
    } catch {
      // Server is not listening yet.
    }
    if (child.exitCode !== null) {
      throw new Error(`next start exited ${child.exitCode} before serving\n${lines.slice(-40).join('\n')}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`next start did not serve /dashboard/agents/create within 120s\n${lines.slice(-40).join('\n')}`)
    }
    await createSleep(500)
  }
}

function createStopServer() {
  if (!createServerChild) return Promise.resolve()
  const child = createServerChild
  createServerChild = null
  return new Promise((resolve) => {
    child.once('close', () => resolve())
    child.kill('SIGTERM')
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 5000)
  })
}

async function createGuestGet(pathname) {
  const base = await createEnsureServer()
  return fetch(`${base}${pathname}`, { redirect: 'manual' })
}

async function createPageJs() {
  const res = await createGuestGet('/dashboard/agents/create')
  assert.strictEqual(res.status, 200, `GET /dashboard/agents/create returned ${res.status} (expected 200 as a guest)`)
  const html = await res.text()
  assert.ok(html.length > 1000, `GET /dashboard/agents/create HTML is suspiciously short (${html.length} chars)`)
  const chunkUrls = [...html.matchAll(/\/_next\/static\/chunks\/[A-Za-z0-9/_-]+\.js/g)].map((m) => m[0])
  assert.ok(chunkUrls.length > 0, 'create page HTML references no JS chunks')
  let js = ''
  for (const url of new Set(chunkUrls)) {
    const chunkRes = await createGuestGet(url)
    assert.strictEqual(chunkRes.status, 200, `chunk ${url} returned ${chunkRes.status}`)
    js += `\n${await chunkRes.text()}`
  }
  return js
}

test('create: GET /dashboard/agents/create as a guest returns 200 HTML, no redirect', async () => {
  const res = await createGuestGet('/dashboard/agents/create')
  assert.strictEqual(res.status, 200, `GET /dashboard/agents/create returned ${res.status} — a guest must not be bounced`)
  assert.ok(![301, 302, 303, 307, 308].includes(res.status), 'GET /dashboard/agents/create redirected a guest')
  assert.ok(!res.headers.get('location'), `GET /dashboard/agents/create redirected to ${res.headers.get('location')}`)
  const contentType = res.headers.get('content-type') || ''
  assert.ok(contentType.includes('text/html'), `GET /dashboard/agents/create is not HTML: ${contentType}`)
})

test('create: clarification gate asks one question with the templates as answers', async () => {
  const js = await createPageJs()
  assert.ok(
    js.includes("I couldn't tell which steps you want"),
    'create page JS has no clarification question (R3.5)',
  )
  for (const name of ['Customer Support Helper', 'New Lead Helper', 'Questions From Your Files']) {
    assert.ok(js.includes(name), `create page JS lacks the clarification answer "${name}"`)
  }
  assert.ok(js.includes('Build it anyway'), 'create page JS has no "Build it anyway" escape from the gate')
})

test('create: signed-in upload ingests via /api/rag/upload and sends documentIds', async () => {
  const js = await createPageJs()
  assert.ok(js.includes('/api/rag/upload'), 'create page JS never calls the existing /api/rag/upload ingest route (R2.1)')
  assert.ok(js.includes('documentIds'), 'create page JS never sends documentIds to generate (R2.1)')
  assert.ok(js.includes('Added to your knowledge base'), 'create page JS shows no embedded/indexed status per file (R2.1)')
  // The PDF-placeholder sentence survives ONLY on the guest path
  // (browser-local, no server extraction); the signed-in path ingests
  // via /api/rag/upload above, so no second 4000-char paste is built
  // for it — asserted by the documentIds + embedded-status checks.
  assert.ok(js.includes('documentId'), 'create page JS never keeps the returned documentId in page state (R2.1)')
})

test('create: guest upload stays browser-local with honest labelling', async () => {
  const js = await createPageJs()
  assert.ok(
    js.includes('kept in this browser only, not in the knowledge base'),
    'create page JS never labels the guest upload as browser-only (R2.1)',
  )
})

test('create: real stage status replaces the fake typewriter log', async () => {
  const js = await createPageJs()
  for (const label of ['Uploading your file', 'Reading and indexing your file', 'Building your agent', 'Checking the steps match']) {
    assert.ok(js.includes(label), `create page JS lacks the real stage label "${label}" (R2.3)`)
  }
  for (const fake of ['Lining the steps up in order', 'Working out the if-this-then-that parts', 'Almost done']) {
    assert.ok(!js.includes(fake), `create page JS still ships the fake typewriter line "${fake}" (R2.3)`)
  }
})

test('create: Step 2 shows the fidelity report from the server', async () => {
  const js = await createPageJs()
  assert.ok(js.includes('Steps you asked for'), 'create page JS has no fidelity-report display (R3.4)')
  assert.ok(js.includes('Extra steps added'), 'create page JS never flags extra steps (R3.4)')
  assert.ok(js.includes('fidelity'), 'create page JS never reads the fidelity field from the generate response (R3.4)')
})

test('create: stop the test server', async () => {
  await createEnsureServer()
  await createStopServer()
  assert.ok(true)
})
