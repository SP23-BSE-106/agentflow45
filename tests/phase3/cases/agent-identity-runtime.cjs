/**
 * Agent-identity runtime tests (Lane A, contract A1/A3/A4).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM) at the
 * runWorkflow-result level — no live server, no live provider.
 *
 * What is covered:
 * - (a) Identity beats the node task phrase: the LLM system prompt is
 *   built from the agent (systemPrompt first), the node's systemPrompt
 *   is appended as task detail only, and the old `You are the "X" node…`
 *   fallback never appears.
 * - (b) An agent with an empty systemPrompt still gets an identity from
 *   prompt + name — agent.prompt is honoured in the graph path.
 * - (c) Greeting: the self-introduction instruction is composed into
 *   the system prompt on the FIRST LLM node call of a first-message run
 *   only — never on later nodes, never on a later conversation unless
 *   the message itself opens like a greeting.
 * - (d) RAG skip with no documents: ok:true, step status 'skipped',
 *   plain-words summary, LLM answers from persona, run row 'success'.
 * - (e) RAG fail with documents present: ok:false with the failing node
 *   named in plain words, never the bare 'one or more nodes failed'.
 * - (f) Partial success (DECIDED semantics): LLM answered + output node
 *   succeeded → ok:true with warnings naming the failed step, run row
 *   'success', stored step still 'failed' — on both the string path and
 *   the item-executor path.
 * - (g) Item path named error: a RAG failure that stops the run before
 *   the LLM answers fails with the node named.
 *
 * What is NOT covered here, honestly: the HTTP 200/502 mapping in
 * /api/execute (the route only maps RunWorkflowResult.ok/warnings/error
 * to status codes — the mapping itself is code-reviewed, not exercised,
 * because the route needs a live session/DB to run); live provider
 * answers (merge-time live proof P1–P4 runs those).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const { buildLlmSystem, isFirstMessage, GREET_INSTRUCTION } = require('@/lib/workflow/identity')

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target) {
  return { id, source, target }
}

/** trigger → llm → output (legacy only, so runWorkflow takes the string path). */
function legacyGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

/** trigger → llm → llm → output (legacy only). */
function twoLlmGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l1', 'First AI step', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('l2', 'Second AI step', 'llm', { systemPrompt: 'Refine the answer.' }),
      node('o', 'Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l1'), edge('e2', 'l1', 'l2'), edge('e3', 'l2', 'o')],
  }
}

/** trigger → rag → llm → output (legacy only) — the live repro shape. */
function ragGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('r', 'Retrieve Context', 'rag', { documentId: 'all' }),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'r'), edge('e2', 'r', 'l'), edge('e3', 'l', 'o')],
  }
}

/** trigger → code → llm → output → api (empty URL): the code node forces the item path. */
function itemGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('c', 'Pass', 'code', { code: 'return items;' }),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
      node('a', 'Call API', 'api', { url: '' }),
    ],
    edges: [edge('e1', 't', 'c'), edge('e2', 'c', 'l'), edge('e3', 'l', 'o'), edge('e4', 'o', 'a')],
  }
}

/** trigger → code → rag → llm → output: the code node forces the item path. */
function itemRagGraph() {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('c', 'Pass', 'code', { code: 'return items;' }),
      node('r', 'Retrieve Context', 'rag', { documentId: 'all' }),
      node('l', 'Answer Writer', 'llm', { systemPrompt: 'Answer briefly.' }),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'c'), edge('e2', 'c', 'r'), edge('e3', 'r', 'l'), edge('e4', 'l', 'o')],
  }
}

async function seedAgent(workflow, extra = {}) {
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: jwtFake.USER_A_ID,
    name: 'Test Agent',
    prompt: 'Answer briefly.',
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
    userId: jwtFake.USER_A_ID,
    agentId,
    status: 'success',
    input: 'Hello.',
    output: 'Hi there.',
    createdAt: new Date(),
  })
}

async function seedChunk(text, vector, documentId = 'doc-1') {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: jwtFake.USER_A_ID,
    documentId,
    text,
    chunkIndex: 0,
    embedding: vector,
  })
}

async function latestRun() {
  const rows = await dbFake.__db.collection('workflow_runs').find({}).sort({ createdAt: -1 }).toArray()
  return rows[0]
}

function lastLlmSystem() {
  // R1: the always-on critic evaluates each output, so the last LLM
  // call is the critic's — these tests assert about the node's own
  // call, which is the last NON-critic one.
  const calls = llmFake.__calls().filter((c) => !llmFake.isCriticCall(c))
  assert.ok(calls.length > 0, 'the LLM was never called')
  return calls[calls.length - 1].system
}

// ── Identity composition (pure unit level) ────────────────────────────

test('identity A1: agent systemPrompt wins, node task is detail only, no node fallback', () => {
  const system = buildLlmSystem({
    agent: { name: 'Greeter Agent', systemPrompt: 'You are Greeter, a friendly greeter.' },
    nodeTask: 'Answer briefly.',
  })
  assert.ok(system.startsWith('You are Greeter, a friendly greeter.'), `identity is not first: ${system}`)
  assert.ok(system.includes('Task for this step: Answer briefly.'), `node task not appended as detail: ${system}`)
  assert.ok(!system.includes('node in an AgentFlow workflow'), `node fallback leaked: ${system}`)
})

test('identity A1: empty systemPrompt falls back to prompt + name', () => {
  const system = buildLlmSystem({
    agent: { name: 'Greeter Agent', systemPrompt: '', prompt: 'Greet visitors politely.' },
    nodeTask: 'Answer briefly.',
  })
  assert.ok(system.includes('Greeter Agent'), `agent name missing: ${system}`)
  assert.ok(system.includes('Greet visitors politely.'), `agent.prompt not honoured: ${system}`)
  assert.ok(system.includes('Task for this step: Answer briefly.'), `node task not appended: ${system}`)
  assert.ok(!system.includes('node in an AgentFlow workflow'), `node fallback leaked: ${system}`)
})

test('identity A1: no prompt and no systemPrompt still names the agent, never the node', () => {
  const system = buildLlmSystem({ agent: { name: 'Shop Helper', systemPrompt: '', prompt: '' } })
  assert.ok(system.includes('Shop Helper'), `agent name missing: ${system}`)
  assert.ok(!system.includes('node in an AgentFlow workflow'), `node fallback leaked: ${system}`)
})

test('identity A3: greet instruction only when greet is set', () => {
  assert.ok(!buildLlmSystem({ agent: { name: 'A' } }).includes(GREET_INSTRUCTION), 'greet leaked without the flag')
  assert.ok(
    buildLlmSystem({ agent: { name: 'A' }, greet: true }).includes(GREET_INSTRUCTION),
    'greet instruction missing with the flag',
  )
})

test('identity A3: first-message detection — zero prior runs, or a greeting opener', () => {
  assert.strictEqual(isFirstMessage({ input: 'What time is it?', priorRunCount: 0 }), true, 'zero prior runs must be a first message')
  assert.strictEqual(isFirstMessage({ input: 'What time is it?', priorRunCount: 3 }), false, 'a later plain question is not a first message')
  for (const opener of ['hello', 'hi', 'hey', 'salam', 'Hello, who are you?', 'who are you?', 'Salam, what do you do?']) {
    assert.strictEqual(isFirstMessage({ input: opener, priorRunCount: 3 }), true, `${opener} must trigger a first-message greeting`)
  }
})

// ── Runtime: identity reaches the model (string path) ─────────────────

test('identity A1 runtime: agent systemPrompt reaches the LLM, node phrase is task detail', async () => {
  const agentId = await seedAgent(legacyGraph(), {
    name: 'Greeter Agent',
    systemPrompt: 'You are Greeter, a friendly greeter.',
    prompt: 'Greet visitors politely.',
  })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  const system = lastLlmSystem()
  assert.ok(system.startsWith('You are Greeter, a friendly greeter.'), `identity is not first: ${system}`)
  assert.ok(system.includes('Task for this step: Answer briefly.'), `node task not appended as detail: ${system}`)
  assert.ok(!system.includes('node in an AgentFlow workflow'), `node fallback leaked into a live system prompt: ${system}`)
})

test('identity A1 runtime: empty-systemPrompt agent still gets identity from prompt + name', async () => {
  const agentId = await seedAgent(legacyGraph(), {
    name: 'Greeter Agent',
    systemPrompt: '',
    prompt: 'Greet visitors politely.',
  })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  const system = lastLlmSystem()
  assert.ok(system.includes('Greeter Agent'), `agent name missing from system prompt: ${system}`)
  assert.ok(system.includes('Greet visitors politely.'), `agent.prompt not honoured in the graph path: ${system}`)
  assert.ok(!system.includes('node in an AgentFlow workflow'), `node fallback leaked: ${system}`)
})

// ── Runtime: greeting (first LLM node only) ───────────────────────────

test('identity A3 runtime: greeting instruction on the first LLM node only', async () => {
  const agentId = await seedAgent(twoLlmGraph(), { name: 'Greeter Agent', systemPrompt: 'You are Greeter.' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'Hello.' })
  assert.strictEqual(result.ok, true, `run failed: ${result.error || JSON.stringify(result.trace)}`)
  const calls = llmFake.__calls()
  // R1: each of the two node calls is evaluated by the always-on
  // critic, so the model is called four times — two node calls, two
  // verdicts. The greeting rule is asserted on the node calls.
  assert.strictEqual(calls.length, 4, `expected 2 node calls + 2 critic evaluations, got ${calls.length}`)
  const nodeCalls = calls.filter((c) => !llmFake.isCriticCall(c))
  assert.strictEqual(nodeCalls.length, 2, `expected 2 node LLM calls, got ${nodeCalls.length}`)
  assert.ok(nodeCalls[0].system.includes(GREET_INSTRUCTION), `first LLM call lacks the greeting instruction: ${nodeCalls[0].system}`)
  assert.ok(!nodeCalls[1].system.includes(GREET_INSTRUCTION), `second LLM call repeats the greeting instruction: ${nodeCalls[1].system}`)
})

test('identity A3 runtime: no greeting on a later plain question, greeting on a greeting opener', async () => {
  const agentId = await seedAgent(legacyGraph(), { name: 'Greeter Agent', systemPrompt: 'You are Greeter.' })
  await seedPriorRun(agentId)
  llmFake.__setText('TEST-LLM-ANSWER')
  await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'What time is it?' })
  assert.ok(!lastLlmSystem().includes(GREET_INSTRUCTION), `later plain question still got the greeting: ${lastLlmSystem()}`)
  await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'hello' })
  assert.ok(lastLlmSystem().includes(GREET_INSTRUCTION), `greeting opener did not trigger the introduction: ${lastLlmSystem()}`)
})

// ── Runtime: RAG skip vs RAG fail (string path) ───────────────────────

test('identity A4(c): RAG with no documents is skipped, LLM answers from persona', async () => {
  const agentId = await seedAgent(ragGraph(), { name: 'Shop Helper Agent', systemPrompt: 'You are Shop Helper.' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'hello, do you sell shoes?' })
  assert.strictEqual(result.ok, true, `no-documents run failed: ${result.error || JSON.stringify(result.trace)}`)
  assert.strictEqual(result.output, 'TEST-LLM-ANSWER', `LLM answer missing: ${JSON.stringify(result)}`)
  assert.ok(Array.isArray(result.warnings) && result.warnings.length > 0, 'no warnings on a skipped-step run')
  assert.ok(result.warnings.some((w) => w.includes('Retrieve Context') && w.includes('skipped')), `warnings do not name the skipped step: ${JSON.stringify(result.warnings)}`)
  const ragStep = result.trace.find((s) => s.name === 'Retrieve Context')
  assert.ok(ragStep, 'no Retrieve Context step in the trace')
  assert.strictEqual(ragStep.status, 'skipped', `RAG step status is not skipped: ${JSON.stringify(ragStep)}`)
  assert.strictEqual(ragStep.summary, 'No documents added yet — skipped this step.', `wrong skip summary: ${ragStep.summary}`)
  const row = await latestRun()
  assert.strictEqual(row.status, 'success', `run row is not success: ${row.status}`)
  const storedRag = row.steps.find((s) => s.name === 'Retrieve Context')
  assert.strictEqual(storedRag.status, 'skipped', `stored RAG step is not skipped: ${JSON.stringify(storedRag)}`)
})

test('identity A4(c): a guest file-search step still fails honestly — guests never skip', async () => {
  const result = await runWorkflowNode({
    node: node('r', 'Retrieve Context', 'rag', { documentId: 'all' }),
    userId: 'guest',
    input: 'What is the refund window?',
  })
  assert.strictEqual(result.ok, false, 'a guest RAG step with no files must fail, not skip')
  assert.strictEqual(result.status, undefined, 'a failed guest RAG step must not carry a skipped status')
  assert.ok((result.error || '').includes('No documents'), `guest RAG error lost its reason: ${result.error}`)
})

test('identity A4(a): RAG with documents present still fails honestly, and the error names the node', async () => {
  const agentId = await seedAgent(ragGraph(), { name: 'Shop Helper Agent', systemPrompt: 'You are Shop Helper.' })
  await seedChunk('A completely unrelated chunk.', embeddingsFake.__basisVector(1))
  llmFake.__setOk(false)
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'hello, do you sell shoes?' })
  assert.strictEqual(result.ok, false, 'a run whose LLM failed must not report ok')
  assert.ok(result.error.includes('Retrieve Context'), `error does not name the failing node: ${result.error}`)
  assert.ok(result.error.includes('Answer Writer'), `error does not name the failed LLM node: ${result.error}`)
  assert.ok(!result.error.includes('one or more nodes failed'), `bare generic error leaked: ${result.error}`)
  const row = await latestRun()
  assert.strictEqual(row.status, 'failed', `run row is not failed: ${row.status}`)
  const storedRag = row.steps.find((s) => s.name === 'Retrieve Context')
  assert.strictEqual(storedRag.status, 'failed', `stored RAG step is not failed: ${JSON.stringify(storedRag)}`)
})

// ── Runtime: partial success (string path) ────────────────────────────

test('identity A4(b) string path: LLM answered + output ok → ok:true with warnings, row success', async () => {
  const agentId = await seedAgent(ragGraph(), { name: 'Shop Helper Agent', systemPrompt: 'You are Shop Helper.' })
  await seedChunk('A completely unrelated chunk.', embeddingsFake.__basisVector(1))
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'hello, do you sell shoes?' })
  // 200-shape at the runWorkflow-result level (what /api/execute maps to
  // HTTP 200 with warnings): ok, the answer, and the step warning.
  assert.strictEqual(result.ok, true, `partial-success run failed: ${result.error || JSON.stringify(result.trace)}`)
  assert.strictEqual(result.output, 'TEST-LLM-ANSWER', 'the answer is missing from the partial-success result')
  assert.strictEqual(result.error, undefined, `partial-success result carries an error: ${result.error}`)
  assert.ok(Array.isArray(result.warnings) && result.warnings.length > 0, 'no warnings on a partial-success run')
  assert.ok(result.warnings.some((w) => w.includes('Retrieve Context') && w.includes('failed')), `warnings do not name the failed step: ${JSON.stringify(result.warnings)}`)
  const row = await latestRun()
  assert.strictEqual(row.status, 'success', `run row is not success on partial success: ${row.status}`)
  const storedRag = row.steps.find((s) => s.name === 'Retrieve Context')
  assert.strictEqual(storedRag.status, 'failed', `stored RAG step must still record the failure: ${JSON.stringify(storedRag)}`)
})

// ── Runtime: item-executor path ───────────────────────────────────────

test('identity A4(b) item path: later step fails after the answer → ok:true with warnings, row success', async () => {
  const agentId = await seedAgent(itemGraph(), { name: 'Shop Helper Agent', systemPrompt: 'You are Shop Helper.' })
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'hello' })
  assert.strictEqual(result.ok, true, `item-path partial-success run failed: ${result.error || JSON.stringify(result.trace)}`)
  assert.strictEqual(result.output, 'TEST-LLM-ANSWER', 'the answer is missing from the item-path result')
  assert.ok(Array.isArray(result.warnings) && result.warnings.length > 0, 'no warnings on an item-path partial-success run')
  assert.ok(result.warnings.some((w) => w.includes('Call API') && w.includes('failed')), `warnings do not name the failed step: ${JSON.stringify(result.warnings)}`)
  const row = await latestRun()
  assert.strictEqual(row.status, 'success', `item-path run row is not success: ${row.status}`)
  const storedApi = row.steps.find((s) => s.name === 'Call API')
  assert.ok(storedApi && storedApi.status === 'failed', `stored API step must still record the failure: ${JSON.stringify(storedApi)}`)
})

test('identity A4(a) item path: RAG failure stops the run before the LLM — error names the node', async () => {
  const agentId = await seedAgent(itemRagGraph(), { name: 'Shop Helper Agent', systemPrompt: 'You are Shop Helper.' })
  await seedChunk('A completely unrelated chunk.', embeddingsFake.__basisVector(1))
  llmFake.__setText('TEST-LLM-ANSWER')
  const result = await runWorkflow({ db: dbFake.__db, userId: jwtFake.USER_A_ID, agentId, input: 'hello, do you sell shoes?' })
  assert.strictEqual(result.ok, false, 'a run stopped before the LLM answered must not report ok')
  assert.ok(result.error.includes('Retrieve Context'), `error does not name the failing node: ${result.error}`)
  assert.ok(!result.error.includes('one or more nodes failed'), `bare generic error leaked: ${result.error}`)
})
