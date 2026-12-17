/**
 * Support-workflow runtime tests (Lane A, S1/S2-runtime/S3/S6 + D1/D2/D3/D4).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * Routing/state design under test (proven here on the legacy string
 * executor — see lane-a-notes.md §1):
 * - The classifier LLM node outputs exactly three lines; the state
 *   carries them, and condition nodes test `state contains
 *   'CATEGORY: <label>'`. Condition verdicts are control flow only —
 *   the executor never replaces the state with 'true'/'false' — so the
 *   classifier text survives the whole condition chain and reaches the
 *   RAG node, which extracts the QUERY: line.
 * - Route A needs a multi-label OR (6 labels); the structured
 *   {field, operator, value} form is a single comparison only, so the
 *   chain uses expression strings with `||` compounds.
 * - The full chain is driven with the REAL classifier node (canned LLM
 *   text is the 3-line output) — no set-node substitute was needed:
 *   the canned text is the same for every LLM node in the run, and the
 *   assertions are on routing/trace/sources, not on the answer wording.
 *
 * What is covered:
 * - Classifier: strict parse, keyword-scan fallback, other/unknown
 *   fallback, category aliases, QUERY extraction.
 * - Condition-chain routing for all 4 routes (A/B/C/D) on the real
 *   executeWorkflow: state flows, RAG gets the QUERY line, sources
 *   carry documentId + documentName, route named in step summaries,
 *   clarify branch runs RAG-free on route D.
 * - Greet node: deterministic emit on opening, skipped on normal runs;
 *   greeting derived from the stored field / persona line / default.
 * - Suggest node: opening-only, grounded on seeded documents, skipped
 *   on normal runs and with no documents.
 * - Opening call via runWorkflow: subgraph, run record shape, greeting
 *   + suggestions; non-support agents get the record greeting, [].
 * - History: validateExecuteHistory caps at 10 / rejects bad shapes;
 *   threading into classifier + answer prompts; absent history is
 *   stateless.
 * - A3 interplay (interface 9): greetRemaining is consumed ONLY by
 *   the first role-'answer' / no-role LLM node — never by
 *   greet/suggest/classify; with a greet node + a recorded opening
 *   run, first real messages get no intro. The clarify node IS a
 *   no-role LLM node, so on route D it may consume greetRemaining and
 *   introduce the agent while asking for clarification (coordinator's
 *   read — intended, and moot in the sandbox flow where the opening
 *   call already ran, so greet is false).
 * - Answer node: citation instruction when grounded, §2 refusal
 *   instruction when no relevant chunks, plain-words no-documents
 *   instruction when the base is empty.
 * - Greeting field: derivation precedence, validation bounds,
 *   stored-step preservation (classification / route / suggestions).
 * - /api/execute route: opening 200 + suggestions, invalid history
 *   400, empty input without opening 400, guest opening 400.
 *
 * What is NOT covered here, honestly: live provider answers (the
 * merge-time live proof P1–P8 runs those); the sandbox UI rendering
 * (Lane C); the 10-node shape generation (Lane D); the item-executor
 * path, which support graphs never take (legacy-only, interface 11).
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const { runWorkflow, validateExecuteHistory } = require('@/lib/workflow/runWorkflow')
const { executeWorkflow, collectStepWarnings } = require('@/lib/workflow/executor')
const {
  runWorkflowNode,
  parseClassifierOutput,
  extractRagQuery,
  formatHistoryBlock,
  SUPPORT_REFUSAL_TEXT,
} = require('@/lib/workflow/nodeRunner')
const { getAgentGreeting } = require('@/lib/agents/greeting')
const { validateAgentFields } = require('@/lib/agents/validation')
const { toStoredSteps } = require('@/lib/mongo/workflowRun')
const { GREET_INSTRUCTION } = require('@/lib/workflow/identity')
const { POST } = require('@/app/api/execute/handler')

const USER = jwtFake.USER_A_ID
const GREETING = 'Hello! Welcome to AgentFlow Support. How can I help you today?'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

const POLICY_EXPRESSION = [
  "state contains 'CATEGORY: billing'",
  "state contains 'CATEGORY: refunds'",
  "state contains 'CATEGORY: free trials'",
  "state contains 'CATEGORY: pricing/subscription plans'",
  "state contains 'CATEGORY: company policies'",
  "state contains 'CATEGORY: account/subscription issues'",
].join(' || ')

/** trigger → greet → suggest → classify → condA → condB → condC → rag → answer → output, clarify → output. */
function supportGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('g', 'Welcome', 'llm', { role: 'greet' }),
      node('s', 'Suggested Questions', 'llm', { role: 'suggest' }),
      node('c', 'Classify Intent', 'llm', { role: 'classify' }),
      node('ca', 'Route A: Policy?', 'condition', { expression: POLICY_EXPRESSION, route: 'A' }),
      node('cb', 'Route B: Product?', 'condition', { expression: "state contains 'CATEGORY: general product questions'", route: 'B' }),
      node('cc', 'Route C: Technical?', 'condition', { expression: "state contains 'CATEGORY: technical support'", route: 'C' }),
      node('r', 'Retrieve Context', 'rag', { documentId: 'all' }),
      node('a', 'Answer Writer', 'llm', { role: 'answer', systemPrompt: 'Answer helpfully.' }),
      node('cl', 'Ask to Clarify', 'llm', { systemPrompt: 'Ask the user to clarify their question.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [
      edge('e1', 't', 'g'),
      edge('e2', 'g', 's'),
      edge('e3', 's', 'c'),
      edge('e4', 'c', 'ca'),
      edge('e5', 'ca', 'r', 'true'),
      edge('e6', 'ca', 'cb', 'false'),
      edge('e7', 'cb', 'r', 'true'),
      edge('e8', 'cb', 'cc', 'false'),
      edge('e9', 'cc', 'r', 'true'),
      edge('e10', 'cc', 'cl', 'false'),
      edge('e11', 'r', 'a'),
      edge('e12', 'a', 'o'),
      edge('e13', 'cl', 'o'),
    ],
  }
}

function classifierText(category, query) {
  const kb = category === 'other/unknown' ? 'no' : 'yes'
  return `CATEGORY: ${category}\nKB_NEEDED: ${kb}\nQUERY: ${query}`
}

async function seedAgent(workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'AI Customer Support Agent',
    prompt: 'Help with billing, subscriptions, refunds, free trials, pricing.',
    status: 'draft',
    workflow,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  })
  return agentId.toHexString()
}

async function seedPriorRun(agentId) {
  await dbFake.__db.collection('workflow_runs').insertOne({
    userId: USER,
    agentId,
    status: 'success',
    input: '',
    output: GREETING,
    opening: true,
    createdAt: new Date(),
  })
}

async function seedDoc(name, chunkText, vector) {
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId,
    userId: USER,
    name,
    source: { type: 'text', filename: name },
    preview: chunkText.slice(0, 200),
    createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: docId.toHexString(),
    text: chunkText,
    chunkIndex: 0,
    embedding: vector,
  })
  return docId.toHexString()
}

async function latestRun() {
  const rows = await dbFake.__db.collection('workflow_runs').find({}).sort({ createdAt: -1 }).toArray()
  return rows[0]
}

function traceNames(trace) {
  return trace.map((step) => step.name)
}

function stepByName(trace, name) {
  return trace.find((step) => step.name === name)
}

// ── Classifier: parse + fallback (pure + node level) ────────────────────

test('classifier: strict parse of the exact 3-line output', async () => {
  llmFake.__setText(classifierText('refunds', 'refund policy window'))
  const result = await runWorkflowNode({
    node: node('c', 'Classify Intent', 'llm', { role: 'classify' }),
    userId: USER,
    input: 'What is your refund policy?',
    originalInput: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(
    result.state,
    'CATEGORY: refunds\nKB_NEEDED: yes\nQUERY: refund policy window',
  )
  assert.deepStrictEqual(result.classification, {
    category: 'refunds',
    kbNeeded: true,
    searchQuery: 'refund policy window',
  })
})

test('classifier: keyword-scan fallback when the format is not followed', async () => {
  llmFake.__setText('The user is asking about billing and charges.')
  const result = await runWorkflowNode({
    node: node('c', 'Classify Intent', 'llm', { role: 'classify' }),
    userId: USER,
    input: 'Why was I charged twice?',
    originalInput: 'Why was I charged twice?',
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.classification.category, 'billing')
  assert.strictEqual(result.classification.kbNeeded, true)
  // Fallback query is the original question, never invented text.
  assert.strictEqual(result.classification.searchQuery, 'Why was I charged twice?')
  assert.ok(result.state.startsWith('CATEGORY: billing\n'))
})

test('classifier: total garbage falls back to other/unknown, KB not needed', async () => {
  llmFake.__setText('flibberty gibbet wobble')
  const result = await runWorkflowNode({
    node: node('c', 'Classify Intent', 'llm', { role: 'classify' }),
    userId: USER,
    input: 'flibberty gibbet',
    originalInput: 'flibberty gibbet',
  })
  assert.deepStrictEqual(result.classification, {
    category: 'other/unknown',
    kbNeeded: false,
    searchQuery: 'flibberty gibbet',
  })
})

test('classifier: category aliases normalise (Free Trial -> free trials)', () => {
  const parsed = parseClassifierOutput(
    'CATEGORY: Free Trial\nKB_NEEDED: yes\nQUERY: trial length',
    'Do you offer a free trial?',
  )
  assert.strictEqual(parsed.category, 'free trials')
  assert.strictEqual(parsed.kbNeeded, true)
  assert.strictEqual(parsed.searchQuery, 'trial length')
})

test('classifier: extractRagQuery pulls the QUERY line, else state as-is', () => {
  assert.strictEqual(
    extractRagQuery(classifierText('refunds', 'refund policy window')),
    'refund policy window',
  )
  assert.strictEqual(extractRagQuery('plain question'), 'plain question')
  assert.strictEqual(
    extractRagQuery('CATEGORY: billing\nKB_NEEDED: yes\nQUERY:   \n'),
    'CATEGORY: billing\nKB_NEEDED: yes\nQUERY:   \n',
  )
})

// ── Greet node ──────────────────────────────────────────────────────────

test('greet: opening emits the stored greeting deterministically, no LLM call', async () => {
  const agent = { name: 'AI Customer Support Agent', greeting: GREETING }
  const result = await runWorkflowNode({
    node: node('g', 'Welcome', 'llm', { role: 'greet' }),
    agent,
    userId: USER,
    input: '',
    originalInput: '',
    opening: true,
  })
  assert.strictEqual(result.state, GREETING)
  assert.strictEqual(result.ok, true)
  assert.strictEqual(llmFake.__calls().length, 0, 'greet must not call the LLM')
})

test('greet: normal runs skip, state unchanged', async () => {
  const result = await runWorkflowNode({
    node: node('g', 'Welcome', 'llm', { role: 'greet' }),
    agent: { name: 'AI Customer Support Agent', greeting: GREETING },
    userId: USER,
    input: 'What is your refund policy?',
    originalInput: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.status, 'skipped')
  assert.strictEqual(result.state, 'What is your refund policy?')
  assert.strictEqual(llmFake.__calls().length, 0)
})

test('greet: derives the greeting from the persona line when no field is stored', async () => {
  const agent = {
    name: 'AI Customer Support Agent',
    systemPrompt: `You are AI Customer Support Agent.\nWhen you first speak in a conversation, introduce yourself with this greeting: "${GREETING}"`,
  }
  const result = await runWorkflowNode({
    node: node('g', 'Welcome', 'llm', { role: 'greet' }),
    agent,
    userId: USER,
    input: '',
    originalInput: '',
    opening: true,
  })
  assert.strictEqual(result.state, GREETING)
})

// ── Suggest node ────────────────────────────────────────────────────────

test('suggest: opening generates grounded questions, state unchanged', async () => {
  await seedDoc('Billing Policy', 'Refunds are issued within 7 days of purchase.', embeddingsFake.__basisVector(0))
  await seedDoc('Free Trial', 'The free trial lasts 14 days.', embeddingsFake.__basisVector(0))
  llmFake.__setText(
    'What is your refund policy?\nHow can I cancel my subscription?\nDoes AgentFlow offer a free trial?\nHow does billing work?\nWhat happens when my subscription expires?',
  )
  const runContext = { documentScope: { kind: 'all' } }
  const result = await runWorkflowNode({
    node: node('s', 'Suggested Questions', 'llm', { role: 'suggest' }),
    userId: USER,
    input: GREETING,
    originalInput: '',
    opening: true,
    runContext,
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.state, GREETING, 'suggest leaves the state (greeting) unchanged')
  assert.strictEqual(result.suggestions.length, 5)
  assert.deepStrictEqual(runContext.suggestions, result.suggestions)
  // The prompt was grounded on the seeded document titles.
  const call = llmFake.__calls()[0]
  assert.ok(call.prompt.includes('Billing Policy'), 'suggest prompt must name the real documents')
  assert.ok(call.prompt.includes('Free Trial'), 'suggest prompt must name the real documents')
})

test('suggest: normal runs skip; no documents skips with the plain-words note', async () => {
  const skipped = await runWorkflowNode({
    node: node('s', 'Suggested Questions', 'llm', { role: 'suggest' }),
    userId: USER,
    input: 'hello',
    originalInput: 'hello',
  })
  assert.strictEqual(skipped.status, 'skipped')
  assert.strictEqual(llmFake.__calls().length, 0)

  const noDocs = await runWorkflowNode({
    node: node('s', 'Suggested Questions', 'llm', { role: 'suggest' }),
    userId: USER,
    input: '',
    originalInput: '',
    opening: true,
  })
  assert.strictEqual(noDocs.status, 'skipped')
  assert.ok(noDocs.summary.includes('No files selected'), `summary: ${noDocs.summary}`)
})

// ── Condition chain: all four routes on the real executor ──────────────

test('routing A: refunds → condA true, RAG with QUERY, answer cites the document', async () => {
  const docId = await seedDoc('Billing Policy', 'Refunds are issued within 7 days of purchase.', embeddingsFake.__basisVector(0))
  llmFake.__setText(classifierText('refunds', 'refund policy window'))
  const result = await executeWorkflow(
    supportGraph(),
    'What is your refund policy?',
    USER,
    { agent: { name: 'AI Customer Support Agent', greeting: GREETING } },
  )
  const names = traceNames(result.trace)
  assert.ok(names.includes('Classify Intent'), `trace: ${names.join(', ')}`)
  assert.ok(names.includes('Retrieve Context'), 'route A must run RAG')
  assert.ok(!names.includes('Ask to Clarify'), 'route A must not clarify')
  const classify = stepByName(result.trace, 'Classify Intent')
  assert.deepStrictEqual(classify.classification, {
    category: 'refunds',
    kbNeeded: true,
    searchQuery: 'refund policy window',
  })
  const condA = stepByName(result.trace, 'Route A: Policy?')
  assert.strictEqual(condA.route, 'A')
  assert.ok(
    condA.summary.startsWith('Route A (policy): condition true — RAG mandatory.'),
    `summary: ${condA.summary}`,
  )
  assert.strictEqual(result.sources.length, 1)
  assert.strictEqual(result.sources[0].documentId, docId)
  assert.strictEqual(result.sources[0].documentName, 'Billing Policy')
  // The answer call was told to cite only the retrieved document.
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 2, 'classify + answer only (greet/suggest skipped, no LLM)')
  assert.ok(calls[1].system.includes('Source: "Billing Policy"') || calls[1].system.includes('Billing Policy'))
})

test('routing B: general product questions → condA false, condB true, RAG runs', async () => {
  await seedDoc('Billing Policy', 'Refunds are issued within 7 days.', embeddingsFake.__basisVector(0))
  llmFake.__setText(classifierText('general product questions', 'what can the product do'))
  const result = await executeWorkflow(supportGraph(), 'What can AgentFlow do?', USER, {})
  const condA = stepByName(result.trace, 'Route A: Policy?')
  const condB = stepByName(result.trace, 'Route B: Product?')
  assert.ok(condA.summary.includes('condition false'), `summary: ${condA.summary}`)
  assert.ok(condB.summary.startsWith('Route B (general product): condition true — RAG when available.'), `summary: ${condB.summary}`)
  assert.ok(traceNames(result.trace).includes('Retrieve Context'))
})

test('routing C: technical support → condA/condB false, condC true, RAG runs', async () => {
  await seedDoc('Billing Policy', 'Refunds are issued within 7 days.', embeddingsFake.__basisVector(0))
  llmFake.__setText(classifierText('technical support', 'app crashes on login'))
  const result = await executeWorkflow(supportGraph(), 'The app crashes on login.', USER, {})
  const condC = stepByName(result.trace, 'Route C: Technical?')
  assert.ok(condC.summary.startsWith('Route C (technical support): condition true — RAG troubleshooting.'), `summary: ${condC.summary}`)
  assert.ok(traceNames(result.trace).includes('Retrieve Context'))
  assert.ok(!traceNames(result.trace).includes('Ask to Clarify'))
})

test('routing D: other/unknown → all conditions false, clarify runs, RAG never runs', async () => {
  await seedDoc('Billing Policy', 'Refunds are issued within 7 days.', embeddingsFake.__basisVector(0))
  llmFake.__setText(classifierText('other/unknown', 'what is the capital of France'))
  const result = await executeWorkflow(supportGraph(), 'What is the capital of France?', USER, {})
  const names = traceNames(result.trace)
  assert.ok(names.includes('Ask to Clarify'), `trace: ${names.join(', ')}`)
  assert.ok(!names.includes('Retrieve Context'), 'route D must not run RAG')
  const condC = stepByName(result.trace, 'Route C: Technical?')
  assert.ok(condC.summary.includes('condition false'), `summary: ${condC.summary}`)
  // The clarify node got the classifier text as a Classification block,
  // never as fake retrieved context.
  const calls = llmFake.__calls()
  const clarifyCall = calls[calls.length - 1]
  assert.ok(clarifyCall.prompt.includes('Classification:'), `prompt: ${clarifyCall.prompt}`)
  assert.ok(!clarifyCall.prompt.includes('Retrieved context:'), `prompt: ${clarifyCall.prompt}`)
})

// ── RAG query + answer retrieval behaviour ────────────────────────────

test('rag: classifier-shaped state retrieves on the QUERY line and names the document', async () => {
  const docId = await seedDoc('Refund Policy', 'Refunds are issued within 7 days of purchase.', embeddingsFake.__basisVector(0))
  const runContext = {}
  const result = await runWorkflowNode({
    node: node('r', 'Retrieve Context', 'rag', { documentId: 'all' }),
    userId: USER,
    input: classifierText('refunds', 'refund policy window'),
    originalInput: 'What is your refund policy?',
    runContext,
  })
  assert.strictEqual(result.ok, true)
  assert.ok(result.state.includes('Refunds are issued within 7 days'))
  assert.strictEqual(result.sources[0].documentId, docId)
  assert.strictEqual(result.sources[0].documentName, 'Refund Policy')
  assert.deepStrictEqual(runContext.retrieval, { status: 'grounded', documentNames: ['Refund Policy'] })
})

test('answer: no relevant chunks → §2 refusal instruction, run still succeeds with warnings', async () => {
  await seedDoc('Billing Policy', 'A completely unrelated chunk about weather.', embeddingsFake.__basisVector(1))
  llmFake.__setText(classifierText('refunds', 'refund policy window'))
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, true, 'partial success: the LLM answered and output ran')
  assert.ok(result.warnings && result.warnings.some((w) => w.includes('Retrieve Context')), `warnings: ${JSON.stringify(result.warnings)}`)
  const calls = llmFake.__calls()
  // R1: the always-on critic evaluates the answer node's output, so
  // the last call is the critic's — the answer call is the last
  // non-critic one.
  const answerCall = [...calls].reverse().find((c) => !llmFake.isCriticCall(c))
  assert.ok(answerCall, 'no answer call found among the LLM calls')
  assert.ok(
    answerCall.system.includes("couldn't find sufficient information"),
    'answer system must carry the §2 refusal instruction',
  )
  assert.ok(answerCall.system.includes(SUPPORT_REFUSAL_TEXT))
})

// ── Partial success (Lane E repair E1, S7) ─────────────────────────────
// Live proof run 2 showed the old rule returning 200 with the classifier's
// three lines — or the raw input — served as the answer when the
// answer/clarify LLM failed under provider quota: ANY ok LLM step counted
// as "the LLM answered", including the classifier and skipped greet/suggest
// nodes. Only an answering LLM step counts now.

test('partial success: classifier text is NOT an answer — answer LLM failed → no partial success', () => {
  const { warnings, partialSuccess } = collectStepWarnings(
    [
      { name: 'Classify Intent', type: 'llm', ok: true, role: 'classify', summary: 'Classified as "other/unknown" (KB not needed); search query: "capital of France".' },
      { name: 'Clarify Request', type: 'llm', ok: false, error: 'Google Gemini (gemini-3.5-flash-lite) key failed (429).', summary: 'Clarify Request failed.' },
      { name: 'Output', type: 'output', ok: true, summary: 'Output ready (269 chars).' },
    ],
    'CATEGORY: other/unknown\nKB_NEEDED: no\nQUERY: capital of France',
  )
  assert.strictEqual(partialSuccess, false, 'classifier output must not count as the LLM answering')
  assert.ok(warnings.some((w) => w.includes('Clarify Request')), `warnings: ${JSON.stringify(warnings)}`)
})

test('partial success: skipped greet/suggest + failed classifier/clarify → input echo is NOT an answer', () => {
  const { partialSuccess } = collectStepWarnings(
    [
      { name: 'Greet', type: 'llm', ok: true, status: 'skipped', role: 'greet', summary: 'Greeting already shown — skipped this step.' },
      { name: 'Suggest Questions', type: 'llm', ok: true, status: 'skipped', role: 'suggest', summary: 'Suggested questions are only generated on opening — skipped this step.' },
      { name: 'Classify Intent', type: 'llm', ok: false, error: 'Google Gemini (gemini-3.5-flash-lite) key failed (429).', summary: 'Classify Intent failed.' },
      { name: 'Clarify Request', type: 'llm', ok: false, error: 'Google Gemini (gemini-3.5-flash-lite) key failed (429).', summary: 'Clarify Request failed.' },
      { name: 'Output', type: 'output', ok: true, summary: 'Output ready (22 chars).' },
    ],
    'and how do I cancel?',
  )
  assert.strictEqual(partialSuccess, false, 'skipped LLM steps must not count as answering; the raw input is not an answer')
})

test('partial success: role-less (legacy) answering LLM still counts — no regression for old graphs', () => {
  const { partialSuccess } = collectStepWarnings(
    [
      { name: 'Answer', type: 'llm', ok: true, summary: 'LLM answered.' },
      { name: 'Retrieve Context', type: 'rag', ok: false, error: 'No relevant documents found.', summary: 'Retrieve Context failed.' },
      { name: 'Output', type: 'output', ok: true, summary: 'Output ready (120 chars).' },
    ],
    'A grounded answer with a citation.',
  )
  assert.strictEqual(partialSuccess, true, 'a role-less answering LLM node must still count (legacy graphs carry no config.role)')
})

test('answer: all LLM calls fail (provider quota) → run fails honestly, never 200 with the input as the answer', async () => {
  llmFake.__setOk(false)
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: 'What is your refund policy?',
  })
  assert.strictEqual(result.ok, false, 'a run whose answering LLM failed must fail, not serve the input as a 200 answer')
  assert.ok(
    typeof result.error === 'string' && (result.error.includes('Ask to Clarify') || result.error.includes('Classify Intent')),
    `error must name the failed LLM step: ${result.error}`,
  )
  // The engine's stale state still rides in result.output on a failed run
  // (and in the 502 body) — but no caller serves it as an answer: the
  // route returns 502 with executed:false, and the sandbox shows only the
  // error on !res.ok. The trace is the honest record of what failed.
  assert.ok(
    result.trace.some((s) => s.name === 'Ask to Clarify' && !s.ok),
    `trace must record the clarify step as failed: ${JSON.stringify(result.trace.map((s) => s.name + ':' + s.ok))}`,
  )
})

test('answer: no documents → skipped RAG, plain-words instruction, run succeeds', async () => {
  llmFake.__setText(classifierText('billing', 'how does billing work'))
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: 'How does billing work?',
  })
  assert.strictEqual(result.ok, true)
  const ragStep = stepByName(result.trace, 'Retrieve Context')
  assert.strictEqual(ragStep.status, 'skipped')
  const calls = llmFake.__calls()
  // R1: the always-on critic evaluates the answer node's output, so
  // the last call is the critic's — the answer call is the last
  // non-critic one.
  const answerCall = [...calls].reverse().find((c) => !llmFake.isCriticCall(c))
  assert.ok(answerCall, 'no answer call found among the LLM calls')
  assert.ok(
    answerCall.system.includes('No knowledge-base documents exist yet'),
    'answer system must note that nothing was retrieved',
  )
  assert.ok(!answerCall.system.includes('Source: "'), 'no citations may be invented with no documents')
})

// ── Opening call ──────────────────────────────────────────────────────

test('opening: subgraph runs greet+suggest only, records the run, returns greeting + suggestions', async () => {
  await seedDoc('Billing Policy', 'Refunds are issued within 7 days of purchase.', embeddingsFake.__basisVector(0))
  await seedDoc('Free Trial', 'The free trial lasts 14 days.', embeddingsFake.__basisVector(0))
  llmFake.__setText(
    'What is your refund policy?\nHow can I cancel my subscription?\nDoes AgentFlow offer a free trial?\nHow does billing work?',
  )
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: '',
    opening: true,
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.opening, true)
  assert.strictEqual(result.output, GREETING)
  assert.strictEqual(result.suggestions.length, 4)
  assert.strictEqual(llmFake.__calls().length, 1, 'opening calls the LLM once (suggest only)')
  const row = await latestRun()
  assert.strictEqual(row.opening, true)
  assert.strictEqual(row.output, GREETING)
  assert.strictEqual(row.status, 'success')
  const greetStep = row.steps.find((s) => s.name === 'Welcome')
  assert.strictEqual(greetStep.status, 'ok')
  const suggestStep = row.steps.find((s) => s.name === 'Suggested Questions')
  assert.strictEqual(suggestStep.suggestions.length, 4)
})

test('opening: non-support agent gets the record greeting and no suggestions', async () => {
  const simple = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
  const agentId = await seedAgent(simple, {
    greeting: GREETING,
    systemPrompt: `You are AI Customer Support Agent.\nWhen you first speak in a conversation, introduce yourself with this greeting: "${GREETING}"`,
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: '',
    opening: true,
  })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.output, GREETING)
  assert.deepStrictEqual(result.suggestions, [])
  assert.strictEqual(llmFake.__calls().length, 0, 'no greet/suggest nodes, no LLM call')
})

// ── History ───────────────────────────────────────────────────────────

test('history: validator caps at the last 10 and rejects bad shapes', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', text: `turn ${i}` }))
  const capped = validateExecuteHistory(twelve)
  assert.strictEqual(capped.ok, true)
  assert.strictEqual(capped.history.length, 10)
  assert.strictEqual(capped.history[0].text, 'turn 2', 'keeps the LAST 10')
  assert.strictEqual(capped.history[9].text, 'turn 11')
  assert.deepStrictEqual(validateExecuteHistory(undefined), { ok: true, history: [] })
  assert.strictEqual(validateExecuteHistory('nope').ok, false)
  assert.strictEqual(validateExecuteHistory([{ role: 'system', text: 'x' }]).ok, false)
  assert.strictEqual(validateExecuteHistory([{ role: 'user', text: 42 }]).ok, false)
  assert.strictEqual(validateExecuteHistory([{ role: 'user' }]).ok, false)
  assert.strictEqual(
    formatHistoryBlock([
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'second' },
    ]),
    'Previous conversation:\nUser: first\nAssistant: second',
  )
})

test('history: prior turns thread into the answer prompt; absent history is stateless', async () => {
  const simple = {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
  const agentId = await seedAgent(simple)
  await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId,
    input: 'what about the refund then?',
    history: [
      { role: 'user', text: 'What is your refund policy?' },
      { role: 'assistant', text: 'Refunds are issued within 7 days.' },
    ],
  })
  const withHistory = llmFake.__calls()[0]
  assert.ok(withHistory.prompt.includes('Previous conversation:'), `prompt: ${withHistory.prompt}`)
  assert.ok(withHistory.prompt.includes('What is your refund policy?'))
  assert.ok(withHistory.prompt.includes('Refunds are issued within 7 days.'))

  llmFake.__reset()
  await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'hello' })
  const stateless = llmFake.__calls()[0]
  assert.ok(!stateless.prompt.includes('Previous conversation:'), 'absent history behaves exactly as today')
})

test('history: classifier prompt is history-aware (RAG query follows)', async () => {
  llmFake.__setText(classifierText('refunds', 'refund for the earlier order'))
  await runWorkflowNode({
    node: node('c', 'Classify Intent', 'llm', { role: 'classify' }),
    userId: USER,
    input: 'what about the refund then?',
    originalInput: 'what about the refund then?',
    history: [
      { role: 'user', text: 'I bought the Pro plan yesterday.' },
      { role: 'assistant', text: 'Thanks — the Pro plan is active on your account.' },
    ],
  })
  const call = llmFake.__calls()[0]
  assert.ok(call.prompt.includes('Previous conversation:'), `prompt: ${call.prompt}`)
  assert.ok(call.prompt.includes('I bought the Pro plan yesterday.'))
})

// ── A3 interplay (interface 9) ────────────────────────────────────────

test('A3: greet node + recorded opening run → first real message gets no intro', async () => {
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  await seedPriorRun(agentId)
  llmFake.__setText(classifierText('billing', 'billing question'))
  await seedDoc('Billing Policy', 'Billing runs monthly.', embeddingsFake.__basisVector(0))
  await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'hello' })
  const calls = llmFake.__calls()
  for (const call of calls) {
    assert.ok(!call.system.includes(GREET_INSTRUCTION), 'no intro after the opening call already greeted')
  }
})

test('A3: no prior run → the answer node introduces itself (fallback kept)', async () => {
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  llmFake.__setText(classifierText('billing', 'billing question'))
  await seedDoc('Billing Policy', 'Billing runs monthly.', embeddingsFake.__basisVector(0))
  await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'hello' })
  const calls = llmFake.__calls()
  // R1: the always-on critic evaluates the answer node's output, so
  // the last call is the critic's — the answer call is the last
  // non-critic one.
  const answerCall = [...calls].reverse().find((c) => !llmFake.isCriticCall(c))
  assert.ok(answerCall, 'no answer call found among the LLM calls')
  assert.ok(answerCall.system.includes(GREET_INSTRUCTION), 'first message without an opening call keeps the intro')
})

test('A3: classify never consumes greetRemaining; route D clarify may (intended)', async () => {
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  llmFake.__setText(classifierText('other/unknown', 'what is the capital of France'))
  await seedDoc('Billing Policy', 'Billing runs monthly.', embeddingsFake.__basisVector(0))
  await runWorkflow({ db: dbFake.__db, userId: USER, agentId, input: 'hello' })
  const calls = llmFake.__calls()
  // R1: each node call is evaluated by the always-on critic (the
  // skipped greet/suggest nodes are not — their passthrough is not
  // generated content), so the model is called four times — classify,
  // clarify, and one verdict each. The greeting rule is asserted on
  // the node calls.
  assert.strictEqual(calls.length, 4, `expected 2 node calls + 2 critic evaluations, got ${calls.length}`)
  const nodeCalls = calls.filter((c) => !llmFake.isCriticCall(c))
  assert.strictEqual(nodeCalls.length, 2, 'classify + clarify only')
  assert.ok(!nodeCalls[0].system.includes(GREET_INSTRUCTION), 'classifier must never consume the greeting')
  // The clarify node is the first role-less LLM node in BFS order, so it
  // consumes greetRemaining and introduces the agent while asking for
  // clarification — intended (coordinator's read): the clarify response
  // is user-facing. Moot in the sandbox flow, where the opening call
  // already ran and greet is false.
  assert.ok(nodeCalls[1].system.includes(GREET_INSTRUCTION), 'clarify may consume the greeting')
})

// ── Greeting field ────────────────────────────────────────────────────

test('greeting: derivation precedence stored > persona line > default', () => {
  assert.strictEqual(
    getAgentGreeting({ name: 'X', greeting: 'Stored hello.', systemPrompt: `When you first speak in a conversation, introduce yourself with this greeting: "Persona hello."` }),
    'Stored hello.',
  )
  assert.strictEqual(
    getAgentGreeting({ name: 'X', systemPrompt: `When you first speak in a conversation, introduce yourself with this greeting: "Persona hello."` }),
    'Persona hello.',
  )
  assert.strictEqual(getAgentGreeting({ name: 'Support Bot' }), "Hello! I'm Support Bot. How can I help you today?")
  assert.strictEqual(getAgentGreeting({}), "Hello! I'm Agent. How can I help you today?")
  assert.strictEqual(getAgentGreeting(null), "Hello! I'm Agent. How can I help you today?")
})

test('greeting: validation bounds (too long 400s, empty means absent)', () => {
  const tooLong = validateAgentFields({ greeting: 'x'.repeat(501) })
  assert.strictEqual(tooLong.ok, false)
  assert.ok(tooLong.errors.join(' ').includes('greeting must be at most 500'))
  const empty = validateAgentFields({ greeting: '   ' })
  assert.strictEqual(empty.ok, true)
  assert.strictEqual(empty.fields.greeting, undefined)
  const good = validateAgentFields({ greeting: '  Hi there.  ' })
  assert.strictEqual(good.ok, true)
  assert.strictEqual(good.fields.greeting, 'Hi there.')
})

test('steps: toStoredSteps preserves classification, route, suggestions (extend-only)', () => {
  const stored = toStoredSteps([
    { nodeId: 'c', name: 'Classify Intent', type: 'llm', ok: true, durationMs: 1, summary: 'Classified as "refunds".', classification: { category: 'refunds', kbNeeded: true, searchQuery: 'refund policy' } },
    { nodeId: 'ca', name: 'Route A: Policy?', type: 'condition', ok: true, durationMs: 1, summary: 'Route A (policy): condition true — RAG mandatory.', route: 'A' },
    { nodeId: 's', name: 'Suggested Questions', type: 'llm', ok: true, durationMs: 1, summary: 'Generated 2 suggested question(s).', suggestions: ['What is your refund policy?', 'How do I cancel?'] },
  ])
  assert.strictEqual(stored.length, 3)
  assert.deepStrictEqual(stored[0].classification, { category: 'refunds', kbNeeded: true, searchQuery: 'refund policy' })
  assert.strictEqual(stored[1].route, 'A')
  assert.deepStrictEqual(stored[2].suggestions, ['What is your refund policy?', 'How do I cancel?'])
  // Rows written before this change (no new fields) still store cleanly.
  const legacy = toStoredSteps([{ nodeId: 'l', name: 'Answer', type: 'llm', ok: true, durationMs: 1, summary: 'Answered.' }])
  assert.strictEqual(legacy[0].classification, undefined)
  assert.strictEqual(legacy[0].route, undefined)
  assert.strictEqual(legacy[0].suggestions, undefined)
})

// ── /api/execute route ────────────────────────────────────────────────

test('route: opening call returns 200 with greeting + suggestions', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedDoc('Billing Policy', 'Refunds are issued within 7 days of purchase.', embeddingsFake.__basisVector(0))
  llmFake.__setText(
    'What is your refund policy?\nHow can I cancel my subscription?\nDoes AgentFlow offer a free trial?\nHow does billing work?',
  )
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  const res = await POST(req('http://localhost:3000/api/execute', { body: { agentId, input: '', opening: true } }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.opening, true)
  assert.strictEqual(body.output, GREETING)
  assert.strictEqual(body.suggestions.length, 4)
})

test('route: invalid history is a 400; empty input without opening is a 400', async () => {
  jwtFake.__setToken('tok-user-a')
  const agentId = await seedAgent(supportGraph(), { greeting: GREETING })
  const badHistory = await POST(
    req('http://localhost:3000/api/execute', { body: { agentId, input: 'hi', history: [{ role: 'system', text: 'x' }] } }),
  )
  assert.strictEqual(badHistory.status, 400)
  const empty = await POST(
    req('http://localhost:3000/api/execute', { body: { agentId, input: '   ' } }),
  )
  assert.strictEqual(empty.status, 400)
})

test('route: guest opening is a 400 (no agentId, no stored greeting)', async () => {
  const res = await POST(
    req('http://localhost:3000/api/execute', {
      body: {
        workflow: { nodes: [node('t', 'Start', 'trigger')], edges: [] },
        input: 'hi',
        opening: true,
      },
    }),
  )
  assert.strictEqual(res.status, 400)
})
