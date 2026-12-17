/**
 * Lane B: multi-document combine + settings wiring regressions.
 *
 * - One document's near-duplicate chunks must not crowd another relevant
 *   document out of topK (soft per-document cap, single-doc fill kept).
 * - Duplicate chunks (same doc+chunk, or identical text) appear once.
 * - RAG chat context is ordered, labelled by source name, budget-trimmed
 *   by dropping whole lowest-ranked chunks (never mid-chunk), and the
 *   returned sources are exactly the chunks put in the prompt.
 * - Invented `Source:` citations in chat are flagged, not grounded.
 * - Workspace defaults.topK actually applies to rag chat + rag query
 *   when the request omits topK; an explicit topK still wins. The
 *   testing sandbox must not hardcode topK:3 over the saved setting.
 * - Hybrid keyword leg honours topK > 10 and hit text is the whole
 *   chunk, not the 300-char source preview.
 * - KB answer citations match the passages actually sent (budget trim).
 * - Workspace settings sanitize legacy/junk values; junk topK in a POST
 *   never overwrites the saved value.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const vectorStore = require('@/lib/rag/vectorStore')
const { parseTopK } = require('@/lib/rag/grounding')
const chat = require('@/app/api/rag/chat/handler')
const query = require('@/app/api/rag/query/handler')
const workspace = require('@/app/api/settings/workspace/handler')
const { hybridSearch } = require('@/lib/knowledge/hybridSearch')
const { answerKbQuestion } = require('@/lib/knowledge/answer')
const store = require('@/lib/knowledge/store')

const USER = jwtFake.USER_A_ID

/** Unit vector whose cosine against basis-0 is exactly s. */
function vec(s) {
  const v = new Array(384).fill(0)
  v[0] = s
  v[1] = Math.sqrt(Math.max(0, 1 - s * s))
  return v
}

async function seedDoc(name) {
  const id = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: id, userId: USER, name, source: { type: 'text', filename: name }, createdAt: new Date(),
  })
  return id.toString()
}

async function seedChunk(text, similarity, documentId, chunkIndex = 0) {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId, text, chunkIndex, embedding: vec(similarity),
  })
}

async function setWorkspaceTopK(topK) {
  await dbFake.__db.collection('workspace_settings').insertOne({
    userId: USER, defaults: { topK },
  })
}

test('combine: one document cannot crowd out another relevant document', async () => {
  const a = await seedDoc('Alpha Policy')
  const b = await seedDoc('Beta Policy')
  await seedChunk('Alpha refund window detail one.', 0.99, a, 0)
  await seedChunk('Alpha refund window detail two.', 0.98, a, 1)
  await seedChunk('Alpha refund window detail three.', 0.97, a, 2)
  await seedChunk('Beta shipping window detail.', 0.90, b, 0)
  const { hits } = await vectorStore.searchChunks({ userId: USER, queryVector: vec(1), topK: 3 })
  assert.strictEqual(hits.length, 3)
  assert.ok(hits.some((h) => h.documentId === b), `Beta crowded out: ${JSON.stringify(hits.map((h) => h.text))}`)
  // Rank order preserved in the combined result.
  const sims = hits.map((h) => h.similarity)
  assert.deepStrictEqual(sims, [...sims].sort((x, y) => y - x))
})

test('combine: single document still fills topK (soft cap, not hard)', async () => {
  const a = await seedDoc('Only Policy')
  for (let i = 0; i < 4; i++) await seedChunk(`Only detail ${i}.`, 0.99 - i * 0.01, a, i)
  const { hits } = await vectorStore.searchChunks({ userId: USER, queryVector: vec(1), topK: 3 })
  assert.strictEqual(hits.length, 3)
})

test('combine: duplicate chunks are de-duplicated', async () => {
  const a = await seedDoc('Alpha Policy')
  const b = await seedDoc('Beta Policy')
  await seedChunk('Same refund text everywhere.', 0.99, a, 0)
  await seedChunk('Same refund text everywhere.', 0.98, a, 0) // duplicate row
  await seedChunk('Same refund text everywhere.', 0.97, b, 0) // identical text, other doc
  await seedChunk('A different shipping detail.', 0.90, b, 1)
  const { hits } = await vectorStore.searchChunks({ userId: USER, queryVector: vec(1), topK: 3 })
  const texts = hits.map((h) => h.text)
  assert.strictEqual(new Set(texts).size, texts.length, `duplicates kept: ${JSON.stringify(texts)}`)
  assert.ok(texts.includes('A different shipping detail.'))
})

test('combine: parseTopK rejects booleans/arrays/objects, keeps numeric strings', async () => {
  assert.strictEqual(parseTopK(true, 3), 3)
  assert.strictEqual(parseTopK([], 3), 3)
  assert.strictEqual(parseTopK({}, 3), 3)
  assert.strictEqual(parseTopK('5', 3), 5)
  assert.strictEqual(parseTopK(0, 3), 1)
})

test('settings: workspace topK applies to rag chat and query; explicit topK wins', async () => {
  jwtFake.__setToken('tok-user-a')
  await setWorkspaceTopK(5)
  for (let i = 0; i < 6; i++) {
    const id = await seedDoc(`Policy ${i}`)
    await seedChunk(`Refund detail number ${i} for the window question.`, 0.99 - i * 0.01, id, 0)
  }
  const chatRes = await chat.POST(req('http://test/api/rag/chat', { body: { question: 'What is the refund window?' } }))
  const chatBody = await readJson(chatRes)
  assert.strictEqual(chatBody.sources.length, 5, `chat ignored workspace topK: ${JSON.stringify(chatBody.sources)}`)

  const queryRes = await query.POST(req('http://test/api/rag/query', { body: { query: 'refund window' } }))
  const queryBody = await readJson(queryRes)
  assert.strictEqual(queryBody.results.length, 5, `query ignored workspace topK: ${JSON.stringify(queryBody.results)}`)

  const explicit = await readJson(await chat.POST(
    req('http://test/api/rag/chat', { body: { question: 'What is the refund window?', topK: 2 } }),
  ))
  assert.strictEqual(explicit.sources.length, 2, 'explicit topK must win over workspace default')
})

test('combine: chat context is labelled by source name and partial evidence is honest', async () => {
  jwtFake.__setToken('tok-user-a')
  const a = await seedDoc('Alpha Policy')
  const b = await seedDoc('Beta Policy')
  await seedChunk('Alpha refund window is seven days.', 0.99, a, 0)
  await seedChunk('Beta shipping window is three days.', 0.95, b, 0)
  const body = await readJson(await chat.POST(
    req('http://test/api/rag/chat', { body: { question: 'Compare the refund and shipping windows?' } }),
  ))
  const system = llmFake.__calls()[0].system
  assert.ok(system.includes('Alpha Policy'), 'context not labelled with Alpha Policy')
  assert.ok(system.includes('Beta Policy'), 'context not labelled with Beta Policy')
  assert.ok(/only part|part of the question|not covered/i.test(system), 'no partial-evidence instruction')
  assert.deepStrictEqual(
    body.sources.map((s) => s.documentName).sort(),
    ['Alpha Policy', 'Beta Policy'],
    'returned sources must name the documents used',
  )
})

test('combine: chat budget drops whole lowest chunks; sources match prompt exactly', async () => {
  jwtFake.__setToken('tok-user-a')
  for (let i = 0; i < 10; i++) {
    const id = await seedDoc(`Long Policy ${i}`)
    await seedChunk(`START${i} ${'x'.repeat(1900)} END${i}`, 0.99 - i * 0.01, id, 0)
  }
  const body = await readJson(await chat.POST(
    req('http://test/api/rag/chat', { body: { question: 'What do the long policies say?', topK: 10 } }),
  ))
  const system = llmFake.__calls()[0].system
  assert.ok(body.sources.length < 10, `budget not enforced: ${body.sources.length} sources`)
  assert.ok(body.sources.length >= 1)
  for (let i = 0; i < body.sources.length; i++) {
    assert.ok(system.includes(`END${i}`), `kept chunk ${i} was cut mid-chunk`)
    assert.strictEqual(body.sources[i].documentName, `Long Policy ${i}`)
  }
  assert.ok(!system.includes(`START${body.sources.length}`), 'dropped chunk still in prompt')
})

test('combine: invented Source citation in chat is flagged not grounded', async () => {
  jwtFake.__setToken('tok-user-a')
  const a = await seedDoc('Alpha Policy')
  await seedChunk('Alpha refund window is seven days.', 0.99, a, 0)
  llmFake.__setText('Refunds take a year.\n\nSource: Invented Rules')
  const body = await readJson(await chat.POST(
    req('http://test/api/rag/chat', { body: { question: 'What is the refund window?' } }),
  ))
  assert.strictEqual(body.grounded, false, JSON.stringify(body))
  assert.deepStrictEqual(body.citationCheck?.invented, ['Invented Rules'])
})

test('hybrid: keyword leg honours topK above 10 and returns whole chunk text', async () => {
  const longTail = 'TAILMARKER'
  for (let i = 0; i < 15; i++) {
    const id = await seedDoc(`Keyword Policy ${i}`)
    const text = `refund window shipping detail ${i} ${'y'.repeat(400)} ${longTail}${i}`
    // Orthogonal embedding: keyword leg only.
    await dbFake.__db.collection('rag_chunks').insertOne({
      userId: USER, documentId: id, text, chunkIndex: 0, embedding: embeddingsFake.__basisVector(1),
    })
  }
  const outcome = await hybridSearch({
    userId: USER, query: 'refund window shipping', queryVector: vec(1), topK: 15,
  })
  assert.strictEqual(outcome.hits.length, 15, `keyword leg capped: ${outcome.hits.length}`)
  assert.ok(outcome.hits.every((h) => h.text.includes(longTail)), 'hit text truncated to preview')
})

test('kb answer: citations match passages sent after budget trim', async () => {
  const kbRow = await store.createKnowledgeBase(USER, { name: 'Budget KB' })
  const kb = { id: String(kbRow._id) }
  for (let i = 0; i < 40; i++) {
    await store.addDocument(USER, kb.id, {
      name: `Doc ${i}`,
      text: `Refund window detail ${i}. ${'z'.repeat(420)}`,
    })
  }
  const answer = await answerKbQuestion({
    userId: USER, knowledgeBaseId: kb.id, question: 'What is the refund window?', topK: 50,
  })
  const system = llmFake.__calls()[0].system
  const passages = (system.match(/\[Passage \d+/g) || []).length
  assert.ok(passages >= 1 && passages < 40, `budget not enforced: ${passages} passages`)
  assert.strictEqual(answer.citations.length, passages, 'citations must equal passages actually used')
  assert.ok(/only part|part of the question|not covered/i.test(system), 'no partial-evidence instruction')
})

test('settings: junk topK never overwrites saved value; legacy junk is sanitized on read', async () => {
  jwtFake.__setToken('tok-user-a')
  await workspace.POST(req('http://test/api/settings/workspace', { body: { defaults: { topK: 7 } } }))
  for (const junk of [null, true, '', [], {}]) {
    const body = await readJson(await workspace.POST(
      req('http://test/api/settings/workspace', { body: { defaults: { topK: junk } } }),
    ))
    assert.strictEqual(body.settings.defaults.topK, 7, `junk topK ${JSON.stringify(junk)} overwrote saved value`)
  }
  // Legacy/corrupt stored document reads back sanitized, not verbatim.
  dbFake.__reset()
  jwtFake.__setToken('tok-user-a')
  await dbFake.__db.collection('workspace_settings').insertOne({
    userId: USER,
    role: 'admin',
    permissions: { canExecute: 'yes', junkFlag: true },
    appearance: { density: 'wide', accent: '' },
    defaults: { topK: 'abc', junk: 1 },
  })
  const got = await readJson(await workspace.GET())
  assert.strictEqual(got.settings.defaults.topK, 3)
  assert.ok(!('junk' in got.settings.defaults))
  assert.strictEqual(got.settings.appearance.density, 'comfortable')
  assert.strictEqual(got.settings.appearance.accent, 'emerald')
  assert.strictEqual(got.settings.permissions.canExecute, true)
  assert.ok(!('junkFlag' in got.settings.permissions))
})

test('settings: testing sandbox does not hardcode topK over the saved setting', async () => {
  const page = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'src', 'app', 'testing-sandbox', 'page.tsx'),
    'utf8',
  )
  assert.ok(!/topK:\s*3/.test(page), 'sandbox still hardcodes topK: 3')
})
