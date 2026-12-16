/**
 * Irrelevant-question handling — Lane B (Job 9, I5 + I6, D1).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider.
 *
 * What is covered:
 * - (I5) The maker skill text contains the frozen canonical sentence
 *   VERBATIM, inside the systemPrompt instruction (after the
 *   "- systemPrompt:" bullet), so the LLM is told to put the rule into
 *   every agent it designs. The plain-words rule and the citation
 *   instruction are still there alongside it.
 * - (I5, flow) A designed systemPrompt carrying the rule survives
 *   `designPersona` verbatim — nothing in the maker-design flow strips
 *   it (designPersona trims only; validateMakerDesign caps length
 *   only). A bad/empty systemPrompt would be repaired, but a present
 *   one passes through untouched.
 * - (I6) RAG chat on an empty knowledge base refuses with the direct
 *   irrelevant wording (adapted to the chat's scope: documents and
 *   workflow runs), keeps the upload-first remedy and the "will not
 *   guess" tail from the original no-documents refusal, makes no LLM
 *   call, and is grounded: false.
 * - (I6) When context IS retrieved, the generation system prompt
 *   carries the irrelevant rule (adapted), while retrieval, citations
 *   and the grounded answer path are unchanged.
 * - (I7) The on-topic-but-undocumented refusal is byte-identical to
 *   NO_RELEVANT_DOCUMENTS_MESSAGE and contains no irrelevant wording
 *   — the two refusals stay distinct.
 * - (Small talk) A greeting still takes the SMALL_TALK_SYSTEM_PROMPT
 *   path: no irrelevant rule in the prompt, no knowledge-base context,
 *   grounded: false.
 *
 * What is NOT covered here, honestly: whether a live model obeys the
 * rule on a real irrelevant question (finish-lane live proof P7 runs
 * that); borderline questions are a model judgment call, and the
 * deterministic empty-KB refusal cannot tell a truly irrelevant
 * question from a relevant one asked before any upload — it states
 * the chat's scope and keeps the upload-first remedy.
 *
 * Runs standalone (`node tests/phase3/cases/irrelevant-maker-rag.cjs`)
 * and via run.cjs (the coordinator registers this file at merge).
 */
'use strict'

// The crypto secret must be set before any product module loads.
process.env['ENCRYPTION_KEY'] = process.env['ENCRYPTION_KEY'] || 'phase3-test-value'
process.env.ALLOW_LOOPBACK_FETCH = 'true'

require('../hooks.cjs')

const { test, run, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const { MAKER_SKILL_PROMPT } = require('@/lib/workflow/makerSkill')
const { PLAIN_WORDS_RULE } = require('@/lib/workflow/plainAnswer')
const { designPersona } = require('@/lib/workflow/generate')
const chat = require('@/app/api/rag/chat/handler')
const { RAG_IRRELEVANT_RULE, RAG_IRRELEVANT_MESSAGE } = require('@/app/api/rag/chat/handler')
const { NO_DOCUMENTS_MESSAGE, NO_RELEVANT_DOCUMENTS_MESSAGE } = require('@/lib/rag/grounding')
const { SMALL_TALK_SYSTEM_PROMPT } = require('@/lib/rag/smallTalk')

/** The frozen canonical sentence (Job 9, D1) — must appear verbatim. */
const FROZEN =
  'If the question is not related to what this agent does or to its documents, say so directly in plain words in one short sentence, then add one short line saying what the agent does help with, and stop. Do not answer the question, do not make up an answer, and do not ask the user to clarify it.'

async function seedChunk(text, vector, documentId = 'doc-1') {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: jwtFake.USER_A_ID,
    documentId,
    text,
    chunkIndex: 0,
    embedding: vector,
  })
}

// ── I5: maker skill ─────────────────────────────────────────────────────

test('irrelevant-maker-rag: maker skill contains the frozen sentence verbatim', () => {
  assert.ok(MAKER_SKILL_PROMPT.includes(FROZEN), 'maker skill is missing the frozen irrelevant-question sentence')
})

test('irrelevant-maker-rag: frozen sentence sits in the systemPrompt instruction', () => {
  const bulletAt = MAKER_SKILL_PROMPT.indexOf('- systemPrompt:')
  assert.ok(bulletAt >= 0, 'maker skill lost its systemPrompt bullet')
  const frozenAt = MAKER_SKILL_PROMPT.indexOf(FROZEN)
  assert.ok(frozenAt > bulletAt, 'frozen sentence is not inside the systemPrompt instruction')
  // The neighbours it must not have displaced.
  assert.ok(MAKER_SKILL_PROMPT.includes(PLAIN_WORDS_RULE), 'maker skill lost the plain-words rule')
  assert.ok(MAKER_SKILL_PROMPT.includes('Source: <document name>'), 'maker skill lost the citation instruction')
  assert.ok(
    MAKER_SKILL_PROMPT.includes('say plainly when it does not know something instead of guessing'),
    'maker skill lost the do-not-guess instruction',
  )
})

test('irrelevant-maker-rag: designed systemPrompt carrying the rule survives designPersona', () => {
  const design = {
    name: 'Refund Helper Agent',
    role: 'researcher',
    greeting: 'Hello! I am Refund Helper Agent, here to help with refunds.',
    tone: 'friendly and polite',
    systemPrompt:
      'You are Refund Helper Agent. You answer refund questions from the documents. ' + FROZEN,
    assumptions: [],
    workflow: { nodes: [{ id: 't', type: 'trigger' }], edges: [['t', 'o']] },
  }
  const { persona, repairedFields } = designPersona(design, 'Answer refund questions from documents.')
  assert.deepStrictEqual(repairedFields, [], `designPersona repaired fields it should not have: ${repairedFields}`)
  assert.ok(
    persona.systemPrompt.includes(FROZEN),
    'designPersona stripped the irrelevant rule from the designed systemPrompt',
  )
  assert.strictEqual(persona.name, 'Refund Helper Agent')
})

// ── I6: RAG chat — empty knowledge base ─────────────────────────────────

test('irrelevant-maker-rag: empty knowledge base refuses with the direct irrelevant wording', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', { body: { question: 'What is the capital of France?' } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, false, JSON.stringify(body))
  assert.strictEqual(body.answer, RAG_IRRELEVANT_MESSAGE, JSON.stringify(body))
  assert.ok(
    body.answer.includes('This question is not related to your documents or your workflow runs'),
    'refusal does not name the question irrelevant to the chat scope',
  )
  assert.ok(
    body.answer.includes('I can help with questions about the documents you upload and about your workflow runs'),
    'refusal does not say what the chat does help with',
  )
  // The original no-documents refusal survives verbatim inside it.
  assert.ok(body.answer.includes(NO_DOCUMENTS_MESSAGE), 'refusal lost the original no-documents text')
  assert.ok(/No documents have been added/i.test(body.answer), 'refusal lost the no-documents phrase')
  assert.ok(body.answer.includes('Upload a document first'), 'refusal lost the upload-first remedy')
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call on a refusal')
})

// ── I6: RAG chat — generation prompt carries the rule ───────────────────

test('irrelevant-maker-rag: grounded generation prompt carries the irrelevant rule', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedChunk('The refund window is seven days.', embeddingsFake.__basisVector(0))
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', { body: { question: 'What is the refund window?' } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.answer, 'TEST-LLM-ANSWER')
  assert.strictEqual(body.sources.length, 1, JSON.stringify(body))
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 1, `expected 1 LLM call, got ${calls.length}`)
  assert.ok(calls[0].system.includes('seven days'), 'the retrieved chunk was not passed to the model')
  assert.ok(
    calls[0].system.includes(RAG_IRRELEVANT_RULE),
    'generation prompt is missing the irrelevant-question rule',
  )
  assert.ok(
    calls[0].system.includes('If the answer is not found in the context, say so clearly.'),
    'generation prompt lost its undocumented-answer instruction',
  )
})

// ── I7: on-topic-but-undocumented refusal stays distinct ────────────────

test('irrelevant-maker-rag: undocumented question keeps the exact undocumented refusal', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedChunk('A completely unrelated chunk.', embeddingsFake.__basisVector(1))
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', { body: { question: 'What is the refund policy?' } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, false, JSON.stringify(body))
  assert.strictEqual(body.answer, NO_RELEVANT_DOCUMENTS_MESSAGE, JSON.stringify(body))
  assert.ok(!body.answer.includes('not related'), 'undocumented refusal must not use irrelevant wording')
  assert.ok(!body.answer.includes('workflow runs'), 'undocumented refusal must not mention workflow runs')
  assert.strictEqual(llmFake.__calls().length, 0, 'no LLM call on a refusal')
})

// ── Small talk untouched ────────────────────────────────────────────────

test('irrelevant-maker-rag: greeting still gets the small-talk reply, not the irrelevant rule', async () => {
  jwtFake.__setToken('tok-user-a')
  const res = await chat.POST(
    req('http://localhost:3000/api/rag/chat', { body: { question: 'Hello' } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.answer, 'TEST-LLM-ANSWER')
  assert.strictEqual(body.grounded, false)
  assert.deepStrictEqual(body.sources, [])
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 1, `expected 1 LLM call, got ${calls.length}`)
  assert.strictEqual(calls[0].system, SMALL_TALK_SYSTEM_PROMPT, 'greeting did not take the small-talk prompt')
  assert.ok(!calls[0].system.includes('not related'), 'greeting prompt must not carry the irrelevant rule')
  assert.ok(!calls[0].system.includes('KNOWLEDGE BASE CONTEXT'), 'greeting took the grounded path')
})

if (require.main === module) {
  run()
}
