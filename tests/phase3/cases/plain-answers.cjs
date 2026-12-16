/**
 * Plain-words answers tests (Job 5, Lane A).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - (W2, unit) scrubPlainAnswer strips every artifact class the
 *   contract names — bold, emphasis, headings, backticks
 *   (inline + fences), [text](url) links (text kept), literal \n / \r
 *   sequences (real newlines), stray bullets, numbered-list
 *   markers — and leaves plain text, citations, snake_case, C#, and a
 *   year opening a line untouched. The scrub is idempotent.
 * - (W3) "Source: <document name>" survives the scrub unchanged, even
 *   when the model bolded it.
 * - (W1) The plain-words rule is in all three prompt sites:
 *   SUPPORT_ANSWER_TASK, buildLlmSystem (every LLM node), and the
 *   maker skill text. The support shape still yields (W5): the answer
 *   node still carries its citation instruction.
 * - (W2/W4, string path) A rigged LLM reply — **bold**, * bullets,
 *   literal \n, a link, backticks — comes out of executeWorkflow clean
 *   with its citation intact, while the classifier's machine format
 *   passes through byte-identical: its three lines are not scrubbed
 *   and its parsed classification is intact.
 * - (W2/W4, run record) Through runWorkflow the stored workflow_runs
 *   row carries the same scrubbed output the caller receives.
 * - (W2/W4, item path) Through executeWorkflowItems the returned
 *   output items are scrubbed and the stored row agrees — while the
 *   answering node's own items keep the raw markdown, proving the
 *   scrub touches the final output only, never per-step data.
 *   Structured JSON items (no string `input`) pass through untouched.
 *
 * What is NOT covered here, honestly: live provider answers (Lane B's
 * live proofs P1–P3 run those); the sandbox UI rendering (phone check
 * owed); the orchestrator's internal chat turns, whose final answer
 * reaches the caller through runWorkflow (covered above).
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')

const { scrubPlainAnswer, PLAIN_WORDS_RULE } = require('@/lib/workflow/plainAnswer')
const { SUPPORT_ANSWER_TASK, SUPPORT_CLASSIFIER_TASK, buildSupportWorkflow } = require('@/lib/workflow/generate')
const { buildLlmSystem } = require('@/lib/workflow/identity')
const { MAKER_SKILL_PROMPT } = require('@/lib/workflow/makerSkill')
const { executeWorkflow } = require('@/lib/workflow/executor')
const { executeWorkflowItems } = require('@/lib/workflow/itemExecutor')
const { runWorkflow } = require('@/lib/workflow/runWorkflow')
const { itemFromText, itemFromJson, itemsToText } = require('@/lib/nodes/items')

const USER = jwtFake.USER_A_ID

// A rigged LLM reply: every artifact class at once, with a citation.
// Written with \\n in source so the runtime string carries LITERAL
// backslash-n sequences, exactly as a model that emits "\n" does.
const RIGGED =
  '**Refunds** take seven days.\\n\\n* Bring your receipt\\n* Ask within 30 days\\n\\n' +
  'See [the refund policy](https://example.test/refunds) and `section 4` for details.\\nSource: Refund Policy'
const RIGGED_CLEAN =
  'Refunds take seven days.\n\nBring your receipt\nAsk within 30 days\n\n' +
  'See the refund policy and section 4 for details.\nSource: Refund Policy'

function node(id, name, type, config = {}) {
  return { id, name, type, description: '', config, position: { x: 0, y: 0 } }
}

function edge(id, source, target, label) {
  return label === undefined ? { id, source, target } : { id, source, target, label }
}

function simpleGraph(llmConfig) {
  return {
    nodes: [
      node('t', 'Start', 'trigger'),
      node('l', 'Answer', 'llm', llmConfig),
      node('o', 'Return Answer', 'output'),
    ],
    edges: [edge('e1', 't', 'l'), edge('e2', 'l', 'o')],
  }
}

// ── W2: scrub unit tests ────────────────────────────────────────────────

test('plain-answers: ** and __ bold markers are stripped, words kept', () => {
  assert.strictEqual(scrubPlainAnswer('The **refund window** is seven days.'), 'The refund window is seven days.')
  assert.strictEqual(scrubPlainAnswer('The __refund window__ is seven days.'), 'The refund window is seven days.')
})

test('plain-answers: * and _ emphasis markers are stripped, words kept', () => {
  assert.strictEqual(scrubPlainAnswer('The *refund* window.'), 'The refund window.')
  assert.strictEqual(scrubPlainAnswer('_Hello_ there.'), 'Hello there.')
})

test('plain-answers: # headings are stripped, words kept', () => {
  assert.strictEqual(scrubPlainAnswer('# Refund Policy\nRefunds take seven days.'), 'Refund Policy\nRefunds take seven days.')
  assert.strictEqual(scrubPlainAnswer('##No space heading'), 'No space heading')
  assert.strictEqual(scrubPlainAnswer('C# is a language.'), 'C# is a language.')
})

test('plain-answers: backticks and code fences are stripped, code text kept', () => {
  assert.strictEqual(scrubPlainAnswer('Use `the portal` to apply.'), 'Use the portal to apply.')
  assert.strictEqual(scrubPlainAnswer('```\ncode here\n```'), 'code here')
  assert.strictEqual(scrubPlainAnswer('```js\nconst x = 1\n```'), 'const x = 1')
})

test('plain-answers: [text](url) links keep the text', () => {
  assert.strictEqual(
    scrubPlainAnswer('See [the policy](https://example.test/p) for details.'),
    'See the policy for details.',
  )
})

test('plain-answers: literal \\n / \\r sequences become real line breaks', () => {
  assert.strictEqual(scrubPlainAnswer('First line\\nSecond line'), 'First line\nSecond line')
  assert.strictEqual(scrubPlainAnswer('First\\r\\nSecond'), 'First\nSecond')
  assert.strictEqual(scrubPlainAnswer('First\\rSecond'), 'First\nSecond')
  assert.strictEqual(scrubPlainAnswer('A\\n\\n\\n\\nB'), 'A\n\nB')
})

test('plain-answers: stray bullets and numbered-list markers are stripped', () => {
  assert.strictEqual(scrubPlainAnswer('* One\n* Two'), 'One\nTwo')
  assert.strictEqual(scrubPlainAnswer('- One\n- Two'), 'One\nTwo')
  assert.strictEqual(scrubPlainAnswer('• One'), 'One')
  assert.strictEqual(scrubPlainAnswer('1. First step\n2. Second step'), 'First step\nSecond step')
  assert.strictEqual(scrubPlainAnswer('> Quoted text'), 'Quoted text')
  // A year opening a line is prose, not a list item — never stripped.
  assert.strictEqual(scrubPlainAnswer('2024. A big year for refunds.'), '2024. A big year for refunds.')
})

test('plain-answers: plain text, snake_case, and empty input are untouched', () => {
  assert.strictEqual(scrubPlainAnswer('Hello, how can I help you today?'), 'Hello, how can I help you today?')
  assert.strictEqual(scrubPlainAnswer('Set config_value to true.'), 'Set config_value to true.')
  assert.strictEqual(scrubPlainAnswer(''), '')
})

test('plain-answers: scrub is idempotent', () => {
  assert.strictEqual(scrubPlainAnswer(scrubPlainAnswer(RIGGED)), RIGGED_CLEAN)
  assert.strictEqual(scrubPlainAnswer(RIGGED), RIGGED_CLEAN)
})

// ── W3: citations survive ───────────────────────────────────────────────

test('plain-answers: Source citations survive the scrub unchanged', () => {
  assert.strictEqual(
    scrubPlainAnswer('Refunds take seven days. Source: Refund Policy'),
    'Refunds take seven days. Source: Refund Policy',
  )
  assert.strictEqual(scrubPlainAnswer('**Source: Refund Policy**'), 'Source: Refund Policy')
  assert.ok(scrubPlainAnswer(RIGGED).includes('Source: Refund Policy'))
})

// ── W1: the rule is in every answering prompt ───────────────────────────

test('plain-answers: SUPPORT_ANSWER_TASK carries the plain-words rule and the citation', () => {
  assert.ok(SUPPORT_ANSWER_TASK.includes('plain words'), SUPPORT_ANSWER_TASK)
  assert.ok(SUPPORT_ANSWER_TASK.includes('Source: <document name>'), SUPPORT_ANSWER_TASK)
  assert.ok(SUPPORT_ANSWER_TASK.includes('no literal backslash-n'), SUPPORT_ANSWER_TASK)
  assert.ok(!SUPPORT_ANSWER_TASK.includes('**'), 'answer task must not itself contain markdown markers')
})

test('plain-answers: buildLlmSystem carries the rule on every LLM node', () => {
  const system = buildLlmSystem({
    agent: { name: 'Greeter Agent', systemPrompt: 'You are Greeter, a friendly greeter.' },
    nodeTask: 'Answer briefly.',
  })
  assert.ok(system.includes(PLAIN_WORDS_RULE), system)
  assert.ok(system.includes('You are Greeter, a friendly greeter.'), system)
  assert.ok(system.includes('Task for this step: Answer briefly.'), system)
})

test('plain-answers: maker skill tells the maker to design plain-words answers', () => {
  assert.ok(MAKER_SKILL_PROMPT.includes(PLAIN_WORDS_RULE), 'maker skill is missing the plain-words rule')
  assert.ok(MAKER_SKILL_PROMPT.includes('Source: <document name>'), 'maker skill lost the citation instruction')
})

test('plain-answers: classifier task format is untouched by W1', () => {
  assert.ok(SUPPORT_CLASSIFIER_TASK.includes('CATEGORY:'), SUPPORT_CLASSIFIER_TASK)
  assert.ok(SUPPORT_CLASSIFIER_TASK.includes('KB_NEEDED:'), SUPPORT_CLASSIFIER_TASK)
  assert.ok(SUPPORT_CLASSIFIER_TASK.includes('QUERY:'), SUPPORT_CLASSIFIER_TASK)
  assert.ok(!SUPPORT_CLASSIFIER_TASK.includes('plain words'), 'classifier task must keep its exact machine format')
})

// ── W5: support shape still yields ──────────────────────────────────────

test('plain-answers: support shape still yields, answer node cites', () => {
  const workflow = buildSupportWorkflow()
  const roles = workflow.nodes
    .filter((n) => n.type === 'llm')
    .map((n) => n.config?.role)
  for (const role of ['greet', 'suggest', 'classify', 'answer']) {
    assert.ok(roles.includes(role), `support shape lost its "${role}" step`)
  }
  const answer = workflow.nodes.find((n) => n.type === 'llm' && n.config?.role === 'answer')
  assert.ok(answer.config.systemPrompt.includes('Source: <document name>'), 'answer node lost its citation instruction')
  assert.ok(answer.config.systemPrompt.includes('plain words'), 'answer node lost the plain-words rule')
  assert.strictEqual(
    workflow.nodes.filter((n) => n.type === 'condition').length,
    8,
    'support condition chain changed',
  )
})

// ── W2/W4: string path — rigged answer scrubbed, classifier untouched ──

test('plain-answers: rigged LLM reply comes out of executeWorkflow clean, citation intact', async () => {
  llmFake.__setText(RIGGED)
  const result = await executeWorkflow(simpleGraph({ systemPrompt: 'Answer briefly.' }), 'How long do refunds take?', USER)
  assert.strictEqual(result.output, RIGGED_CLEAN)
  assert.ok(!result.output.includes('*'), result.output)
  assert.ok(!result.output.includes('`'), result.output)
  assert.ok(!result.output.includes('#'), result.output)
  assert.ok(!result.output.includes('\\n'), 'literal backslash-n survived the scrub')
  assert.ok(result.output.includes('Source: Refund Policy'), result.output)
})

test('plain-answers: classifier three-line output passes through byte-identical', async () => {
  const classified = 'CATEGORY: refunds\nKB_NEEDED: yes\nQUERY: refund policy window'
  llmFake.__setText(classified)
  const graph = simpleGraph({ role: 'classify', systemPrompt: SUPPORT_CLASSIFIER_TASK })
  const result = await executeWorkflow(graph, 'How long do refunds take?', USER)
  assert.strictEqual(result.output, classified, 'scrub must be a no-op on the machine format')
  const step = result.trace.find((s) => s.type === 'llm')
  assert.ok(step, 'no llm trace step')
  assert.strictEqual(step.classification.category, 'refunds')
  assert.strictEqual(step.classification.kbNeeded, true)
  assert.strictEqual(step.classification.searchQuery, 'refund policy window')
})

// ── W2/W4: run record agrees with the returned answer ───────────────────

test('plain-answers: runWorkflow stores the same scrubbed output it returns', async () => {
  llmFake.__setText(RIGGED)
  const agentId = new ObjectId()
  await dbFake.__db.collection('agents').insertOne({
    _id: agentId,
    userId: USER,
    name: 'Plain Answers Agent',
    prompt: 'Answer questions.',
    status: 'draft',
    workflow: simpleGraph({ systemPrompt: 'Answer briefly.' }),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const result = await runWorkflow({
    db: dbFake.__db,
    userId: USER,
    agentId: agentId.toHexString(),
    input: 'How long do refunds take?',
  })
  assert.strictEqual(result.output, RIGGED_CLEAN)
  const rows = await dbFake.__db.collection('workflow_runs').find({}).sort({ createdAt: -1 }).toArray()
  assert.ok(rows.length > 0, 'no run row was recorded')
  assert.strictEqual(rows[0].output, RIGGED_CLEAN, 'stored run output differs from the returned answer')
})

// ── W2/W4: item path — output scrubbed, per-step items raw ──────────────

test('plain-answers: item executor scrubs the final output, never the step items', async () => {
  llmFake.__setText(RIGGED)
  const executionId = new ObjectId().toHexString()
  const result = await executeWorkflowItems(
    simpleGraph({ systemPrompt: 'Answer briefly.' }),
    [itemFromText('How long do refunds take?')],
    { userId: USER, agentId: 'plain-answers-agent', workflowId: 'plain-answers-agent', executionId },
  )
  assert.strictEqual(itemsToText(result.output), RIGGED_CLEAN)
  const llmStep = result.nodeResults.find((s) => s.type === 'llm')
  assert.ok(llmStep, 'no llm node result')
  assert.strictEqual(
    itemsToText(llmStep.items),
    RIGGED,
    'the answering step’s own items must stay raw — only the final output is scrubbed',
  )
  const row = await dbFake.__db.collection('workflow_runs').findOne({ _id: new ObjectId(executionId) })
  assert.ok(row, 'no run row was recorded for the item run')
  assert.strictEqual(row.output, RIGGED_CLEAN, 'stored item-run output differs from the returned answer')
})

test('plain-answers: item executor leaves structured JSON output untouched', async () => {
  const jsonItems = [itemFromJson({ score: 9, note: 'a*b **bold** text' })]
  const { scrubFinalOutputItems } = require('@/lib/workflow/itemExecutor')
  const scrubbed = scrubFinalOutputItems(jsonItems)
  assert.strictEqual(scrubbed.length, 1)
  assert.deepStrictEqual(scrubbed[0].json, { score: 9, note: 'a*b **bold** text' })
  assert.strictEqual(itemsToText(scrubbed), '{"score":9,"note":"a*b **bold** text"}')
})
