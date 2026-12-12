/**
 * Irrelevant-question handling tests (Job 9, Lane A).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - (I1) One canonical IRRELEVANT_QUESTION_RULE in plainAnswer.ts,
 *   worded once with the approved D1 shape: one short sentence naming
 *   the question irrelevant, one line on what the agent does help
 *   with, then stop — no answering, no made-up answer, no asking the
 *   user to clarify.
 * - (I2) buildLlmSystem carries the rule on every LLM node, the same
 *   way PLAIN_WORDS_RULE is carried. The classifier's structured
 *   machine format is untouched (its task keeps the exact three lines
 *   and carries neither rule), and greetings / "who are you?" are
 *   still openers — the greet instruction is composed before the rule
 *   and the rule speaks about questions, so a greeting still produces
 *   a greeting/introduction.
 * - (I3) SUPPORT_CLARIFY_TASK IS the direct irrelevant answer (D2
 *   approved): it no longer asks the user to clarify. Classifier
 *   routing is unchanged — "other/unknown" is still a label, the
 *   classifier task still lists it, and the last condition's false
 *   edge still lands on the clarify node (route D), which still
 *   connects to output.
 * - (I4) SUPPORT_ANSWER_TASK carries the rule too, so a mis-classified
 *   irrelevant question reaching the answer node still gets the direct
 *   irrelevant answer.
 * - (I7) The on-topic-but-undocumented §2 refusal is untouched and
 *   distinct from the irrelevant answer: the exact refusal sentence
 *   is still in the answer task, and neither refusal contains the
 *   other's wording.
 *
 * What is NOT covered here, honestly: live provider behaviour (the
 * rule is a prompt instruction, not a deterministic filter — the
 * finish lane's live proofs P1–P7 run real irrelevant prompts against
 * real agents); the sandbox UI rendering (phone check owed).
 */
'use strict'

const { test, assert } = require('../harness.cjs')

const { IRRELEVANT_QUESTION_RULE, PLAIN_WORDS_RULE } = require('@/lib/workflow/plainAnswer')
const {
  SUPPORT_ANSWER_TASK,
  SUPPORT_CLARIFY_TASK,
  SUPPORT_CLASSIFIER_LABELS,
  SUPPORT_CLASSIFIER_TASK,
  SUPPORT_CONDITIONS,
  buildSupportWorkflow,
} = require('@/lib/workflow/generate')
const { buildLlmSystem, GREET_INSTRUCTION, isGreetingOpener } = require('@/lib/workflow/identity')

// The frozen D1 wording (contract §1/I1, approved 2026-11-28).
const D1_WORDING =
  'If the question is not related to what this agent does or to its documents, say so directly in plain words in one short sentence, then add one short line saying what the agent does help with, and stop. Do not answer the question, do not make up an answer, and do not ask the user to clarify it.'

// The §2 refusal, verbatim from SUPPORT_ANSWER_TASK — on-topic but
// undocumented. Untouched by Job 9 (I7).
const SECTION_2_REFUSAL =
  "I'm sorry, but I couldn't find sufficient information about this in the available AgentFlow documentation. I don't want to provide you with incorrect information."

// ── I1: one canonical rule, D1 shape ────────────────────────────────────

test('irrelevant-prompts: IRRELEVANT_QUESTION_RULE is the frozen D1 wording', () => {
  assert.strictEqual(IRRELEVANT_QUESTION_RULE, D1_WORDING)
})

test('irrelevant-prompts: rule shape — direct sentence, what-it-does line, stop, three prohibitions', () => {
  assert.ok(IRRELEVANT_QUESTION_RULE.includes('not related to what this agent does'), IRRELEVANT_QUESTION_RULE)
  assert.ok(IRRELEVANT_QUESTION_RULE.includes('in one short sentence'), IRRELEVANT_QUESTION_RULE)
  assert.ok(IRRELEVANT_QUESTION_RULE.includes('what the agent does help with'), IRRELEVANT_QUESTION_RULE)
  assert.ok(IRRELEVANT_QUESTION_RULE.includes('and stop'), IRRELEVANT_QUESTION_RULE)
  assert.ok(IRRELEVANT_QUESTION_RULE.includes('Do not answer the question'), IRRELEVANT_QUESTION_RULE)
  assert.ok(IRRELEVANT_QUESTION_RULE.includes('do not make up an answer'), IRRELEVANT_QUESTION_RULE)
  assert.ok(IRRELEVANT_QUESTION_RULE.includes('do not ask the user to clarify it'), IRRELEVANT_QUESTION_RULE)
  assert.ok(!IRRELEVANT_QUESTION_RULE.includes('**'), 'rule must not itself contain markdown markers')
})

// ── I2: buildLlmSystem carries the rule; classifier + greeting guards ──

test('irrelevant-prompts: buildLlmSystem carries the rule on every LLM node', () => {
  const system = buildLlmSystem({
    agent: { name: 'Support Agent', systemPrompt: 'You are Support, a helpful support agent.' },
    nodeTask: 'Answer briefly.',
  })
  assert.ok(system.includes(IRRELEVANT_QUESTION_RULE), system)
  assert.ok(system.includes(PLAIN_WORDS_RULE), system)
  assert.ok(system.includes('You are Support, a helpful support agent.'), system)
  assert.ok(system.includes('Task for this step: Answer briefly.'), system)
})

test('irrelevant-prompts: buildLlmSystem carries the rule with no agent persona either', () => {
  const system = buildLlmSystem({ agent: { name: 'Helper', prompt: 'Help with orders.' } })
  assert.ok(system.includes(IRRELEVANT_QUESTION_RULE), system)
  assert.ok(system.includes('Help with orders.'), system)
})

test('irrelevant-prompts: classifier task keeps its exact machine format — no rule in it', () => {
  assert.ok(SUPPORT_CLASSIFIER_TASK.includes('CATEGORY:'), SUPPORT_CLASSIFIER_TASK)
  assert.ok(SUPPORT_CLASSIFIER_TASK.includes('KB_NEEDED:'), SUPPORT_CLASSIFIER_TASK)
  assert.ok(SUPPORT_CLASSIFIER_TASK.includes('QUERY:'), SUPPORT_CLASSIFIER_TASK)
  assert.ok(SUPPORT_CLASSIFIER_TASK.includes('other/unknown'), SUPPORT_CLASSIFIER_TASK)
  assert.ok(!SUPPORT_CLASSIFIER_TASK.includes('plain words'), 'classifier task must keep its exact machine format')
  assert.ok(!SUPPORT_CLASSIFIER_TASK.includes('irrelevant'), 'classifier task must not carry the irrelevant rule')
  assert.ok(!SUPPORT_CLASSIFIER_TASK.includes(IRRELEVANT_QUESTION_RULE), 'classifier task must not carry the rule')
})

test('irrelevant-prompts: greet instruction still wins for openers — composed before the rule', () => {
  const system = buildLlmSystem({
    agent: { name: 'Greeter Agent', systemPrompt: 'You are Greeter, a friendly greeter.' },
    greet: true,
  })
  assert.ok(system.includes(GREET_INSTRUCTION), system)
  assert.ok(system.includes(IRRELEVANT_QUESTION_RULE), system)
  assert.ok(
    system.indexOf(GREET_INSTRUCTION) < system.indexOf(IRRELEVANT_QUESTION_RULE),
    'greet instruction must come before the irrelevant rule',
  )
  // A greeting is not a question about the agent's job: the opener
  // detector still treats it as a greeting, not as an irrelevant
  // question.
  assert.strictEqual(isGreetingOpener('hi'), true)
  assert.strictEqual(isGreetingOpener('hello'), true)
  assert.strictEqual(isGreetingOpener('who are you?'), true)
  assert.strictEqual(isGreetingOpener("what's your name?"), true)
  assert.strictEqual(isGreetingOpener('What is the capital of France?'), false)
})

// ── I3: Route D gives the direct irrelevant answer ──────────────────────

test('irrelevant-prompts: clarify task IS the direct irrelevant answer, not a clarification ask', () => {
  assert.strictEqual(SUPPORT_CLARIFY_TASK, IRRELEVANT_QUESTION_RULE)
  // The old wording asked the user to clarify; the new task forbids
  // it instead ("do not ask the user to clarify it").
  assert.ok(!SUPPORT_CLARIFY_TASK.includes('Ask the user to clarify'), SUPPORT_CLARIFY_TASK)
  assert.ok(SUPPORT_CLARIFY_TASK.includes('do not ask the user to clarify it'), SUPPORT_CLARIFY_TASK)
})

test('irrelevant-prompts: classifier routing of other/unknown to the clarify node is unchanged', () => {
  assert.ok(SUPPORT_CLASSIFIER_LABELS.includes('other/unknown'), 'other/unknown label is gone')
  assert.strictEqual(SUPPORT_CONDITIONS.length, 8, 'support condition chain changed')
  const workflow = buildSupportWorkflow()
  const clarify = workflow.nodes.find((n) => n.id === 'clarify')
  assert.ok(clarify, 'support shape lost its clarify node')
  assert.strictEqual(clarify.type, 'llm')
  assert.strictEqual(clarify.name, 'Clarify Request', 'clarify node name changed')
  assert.strictEqual(clarify.config.route, 'D', 'clarify node lost its route D marker')
  assert.strictEqual(clarify.config.systemPrompt, SUPPORT_CLARIFY_TASK, 'clarify node does not carry the new task')
  // The last condition's false edge still lands on clarify (route D),
  // and clarify still connects to output.
  const lastCondition = workflow.nodes.find((n) => n.id === 'c8')
  assert.ok(lastCondition, 'support shape lost its last condition node')
  const falseEdge = workflow.edges.find((e) => e.source === 'c8' && e.label === 'false')
  assert.ok(falseEdge, 'last condition lost its false edge')
  assert.strictEqual(falseEdge.target, 'clarify')
  const outEdge = workflow.edges.find((e) => e.source === 'clarify')
  assert.ok(outEdge, 'clarify node lost its edge to output')
  assert.strictEqual(outEdge.target, 'out')
})

// ── I4: answer node carries the rule too ────────────────────────────────

test('irrelevant-prompts: SUPPORT_ANSWER_TASK carries the irrelevant rule', () => {
  assert.ok(SUPPORT_ANSWER_TASK.includes(IRRELEVANT_QUESTION_RULE), SUPPORT_ANSWER_TASK)
  assert.ok(SUPPORT_ANSWER_TASK.includes(PLAIN_WORDS_RULE), SUPPORT_ANSWER_TASK)
  assert.ok(SUPPORT_ANSWER_TASK.includes('Source: <document name>'), SUPPORT_ANSWER_TASK)
  assert.ok(!SUPPORT_ANSWER_TASK.includes('**'), 'answer task must not itself contain markdown markers')
})

test('irrelevant-prompts: support shape answer node carries the rule, clarify node carries it too', () => {
  const workflow = buildSupportWorkflow()
  const answer = workflow.nodes.find((n) => n.type === 'llm' && n.config?.role === 'answer')
  assert.ok(answer, 'support shape lost its answer node')
  assert.ok(answer.config.systemPrompt.includes(IRRELEVANT_QUESTION_RULE), 'answer node lost the irrelevant rule')
  assert.ok(answer.config.systemPrompt.includes('Source: <document name>'), 'answer node lost its citation instruction')
  const clarify = workflow.nodes.find((n) => n.id === 'clarify')
  assert.ok(clarify.config.systemPrompt.includes(IRRELEVANT_QUESTION_RULE), 'clarify node lost the irrelevant rule')
})

// ── I7: the §2 refusal is untouched and distinct ────────────────────────

test('irrelevant-prompts: §2 refusal is unchanged in the answer task', () => {
  assert.ok(SUPPORT_ANSWER_TASK.includes(SECTION_2_REFUSAL), SUPPORT_ANSWER_TASK)
})

test('irrelevant-prompts: §2 refusal and irrelevant answer stay distinct', () => {
  // Neither refusal contains the other's wording.
  assert.ok(!IRRELEVANT_QUESTION_RULE.includes("couldn't find sufficient information"), IRRELEVANT_QUESTION_RULE)
  assert.ok(!SECTION_2_REFUSAL.toLowerCase().includes('irrelevant'), SECTION_2_REFUSAL)
  assert.ok(!SECTION_2_REFUSAL.includes('what the agent does help with'), SECTION_2_REFUSAL)
  assert.notStrictEqual(IRRELEVANT_QUESTION_RULE, SECTION_2_REFUSAL)
  // Both live in the answer task, as separate conditional refusals.
  assert.ok(SUPPORT_ANSWER_TASK.includes(SECTION_2_REFUSAL), SUPPORT_ANSWER_TASK)
  assert.ok(SUPPORT_ANSWER_TASK.includes(IRRELEVANT_QUESTION_RULE), SUPPORT_ANSWER_TASK)
})
