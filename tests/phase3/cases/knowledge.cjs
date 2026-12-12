/**
 * Knowledge-base + hybrid-search + RAG-node KB selection tests (AF-016).
 *
 * Through the phase-3 require hook (fake DB, fake JWT, fake LLM, fake
 * embeddings) — no live server, no live provider, no network.
 *
 * The embeddings fake returns the same fixed 384-dim vector for every
 * chunk and every query (default basis 0), so vector scores are exact:
 * a chunk scores 1.0 against the default query vector and 0.0 against
 * an orthogonal one. Keyword scores do the differentiating where the
 * test needs it. URL fetching is tested with a stub fetcher passed to
 * the store — the handler never touches the network in tests.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const knowledge = require('@/app/api/knowledge/handler')
const store = require('@/lib/knowledge/store')
const { fetchUrlText } = require('@/lib/knowledge/fetch')
const { runWorkflowNode, resolveRagKbScope } = require('@/lib/workflow/nodeRunner')

const USER = jwtFake.USER_A_ID

const V1_TEXT = 'The refund window is seven days.'
const V2_TEXT = 'The refund window is thirty days.'

function authA() {
  jwtFake.__setToken('tok-user-a')
}

function authB() {
  jwtFake.__setToken('tok-user-b')
}

async function createKb(name = 'Support Docs') {
  authA()
  const res = await knowledge.POST(
    req('http://localhost:3000/api/knowledge', { body: { name } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  return body.knowledgeBase.id
}

async function addDoc(kbId, name, text) {
  const res = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents`, { body: { name, text } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 201, JSON.stringify(body))
  return body.document
}

test('kb: create + list returns the KB', async () => {
  authA()
  const kbId = await createKb('Support Docs')
  const res = await knowledge.GET(req('http://localhost:3000/api/knowledge', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.knowledgeBases.length, 1)
  assert.strictEqual(body.knowledgeBases[0].id, kbId)
  assert.strictEqual(body.knowledgeBases[0].name, 'Support Docs')
})

test('kb: guests cannot use it', async () => {
  const res = await knowledge.GET(req('http://localhost:3000/api/knowledge', { method: 'GET' }))
  assert.strictEqual(res.status, 401, JSON.stringify(await readJson(res)))
})

test('kb: create without a name is 400; duplicate name is 409', async () => {
  authA()
  const noName = await knowledge.POST(req('http://localhost:3000/api/knowledge', { body: {} }))
  assert.strictEqual(noName.status, 400, JSON.stringify(await readJson(noName)))
  await createKb('Support Docs')
  const dup = await knowledge.POST(req('http://localhost:3000/api/knowledge', { body: { name: 'Support Docs' } }))
  assert.strictEqual(dup.status, 409, JSON.stringify(await readJson(dup)))
})

test('kb: another user cannot see, rename or delete it', async () => {
  const kbId = await createKb('Support Docs')
  authB()
  const list = await knowledge.GET(req('http://localhost:3000/api/knowledge', { method: 'GET' }))
  assert.deepStrictEqual((await readJson(list)).knowledgeBases, [])
  const get = await knowledge.GET(req(`http://localhost:3000/api/knowledge/${kbId}`, { method: 'GET' }))
  assert.strictEqual(get.status, 404)
  const patch = await knowledge.PATCH(
    req(`http://localhost:3000/api/knowledge/${kbId}`, { method: 'PATCH', body: { name: 'Hijacked' } }),
  )
  assert.strictEqual(patch.status, 404)
  const del = await knowledge.DELETE(
    req(`http://localhost:3000/api/knowledge/${kbId}`, { method: 'DELETE' }),
  )
  assert.strictEqual(del.status, 404)
  // Still there for the owner.
  authA()
  const mine = await knowledge.GET(req(`http://localhost:3000/api/knowledge/${kbId}`, { method: 'GET' }))
  assert.strictEqual(mine.status, 200, JSON.stringify(await readJson(mine)))
})

test('kb: rename works; rename to an existing name is 409', async () => {
  const kbId = await createKb('Support Docs')
  await createKb('Billing Docs')
  authA()
  const renamed = await knowledge.PATCH(
    req(`http://localhost:3000/api/knowledge/${kbId}`, { method: 'PATCH', body: { name: 'Help Centre' } }),
  )
  const renamedBody = await readJson(renamed)
  assert.strictEqual(renamed.status, 200, JSON.stringify(renamedBody))
  assert.strictEqual(renamedBody.knowledgeBase.name, 'Help Centre')
  const clash = await knowledge.PATCH(
    req(`http://localhost:3000/api/knowledge/${kbId}`, { method: 'PATCH', body: { name: 'Billing Docs' } }),
  )
  assert.strictEqual(clash.status, 409)
})

test('kb: add a text document — version 1, chunks stored, listed', async () => {
  const kbId = await createKb()
  const doc = await addDoc(kbId, 'Refund Policy', V1_TEXT)
  assert.strictEqual(doc.version, 1)
  assert.strictEqual(doc.name, 'Refund Policy')
  authA()
  const list = await knowledge.GET(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents`, { method: 'GET' }),
  )
  const listBody = await readJson(list)
  assert.strictEqual(listBody.documents.length, 1)
  assert.strictEqual(listBody.documents[0].version, 1)
  assert.ok(listBody.documents[0].chunks >= 1, JSON.stringify(listBody))
  const one = await knowledge.GET(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents/${doc.documentKey}`, { method: 'GET' }),
  )
  const oneBody = await readJson(one)
  assert.strictEqual(oneBody.versionCount, 1)
  assert.strictEqual(oneBody.latest.version, 1)
})

test('kb: add document to a missing KB is 404; empty text is 400', async () => {
  authA()
  const missing = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${new ObjectId().toHexString()}/documents`, {
      body: { name: 'X', text: 'hello' },
    }),
  )
  assert.strictEqual(missing.status, 404)
  const kbId = await createKb()
  const empty = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents`, { body: { name: 'X', text: '   ' } }),
  )
  assert.strictEqual(empty.status, 400)
})

test('kb: editing a document creates version 2 and keeps version 1', async () => {
  const kbId = await createKb()
  const doc = await addDoc(kbId, 'Refund Policy', V1_TEXT)
  authA()
  const edited = await knowledge.PUT(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents/${doc.documentKey}`, {
      method: 'PUT',
      body: { text: V2_TEXT },
    }),
  )
  const editedBody = await readJson(edited)
  assert.strictEqual(edited.status, 200, JSON.stringify(editedBody))
  assert.strictEqual(editedBody.document.version, 2)
  const all = await knowledge.GET(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents?versions=all`, { method: 'GET' }),
  )
  const allBody = await readJson(all)
  assert.strictEqual(allBody.documents.length, 2, JSON.stringify(allBody))
  assert.deepStrictEqual(
    allBody.documents.map((d) => d.version).sort(),
    [1, 2],
  )
  const latest = await knowledge.GET(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents`, { method: 'GET' }),
  )
  const latestBody = await readJson(latest)
  assert.strictEqual(latestBody.documents.length, 1)
  assert.strictEqual(latestBody.documents[0].version, 2)
})

test('kb: search latest finds v2, pinned v1 finds v1 only', async () => {
  const kbId = await createKb()
  const doc = await addDoc(kbId, 'Refund Policy', V1_TEXT)
  authA()
  await knowledge.PUT(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents/${doc.documentKey}`, {
      method: 'PUT',
      body: { text: V2_TEXT },
    }),
  )
  const latestRes = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, {
      body: { query: 'refund window thirty days' },
    }),
  )
  const latest = await readJson(latestRes)
  assert.strictEqual(latestRes.status, 200, JSON.stringify(latest))
  assert.ok(latest.results.length >= 1, JSON.stringify(latest))
  assert.ok(latest.results.every((r) => r.version === 2), JSON.stringify(latest.results))
  assert.ok(latest.results[0].text.includes('thirty days'), JSON.stringify(latest.results[0]))
  const pinnedRes = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, {
      body: { query: 'refund window seven days', version: 1 },
    }),
  )
  const pinned = await readJson(pinnedRes)
  assert.strictEqual(pinnedRes.status, 200, JSON.stringify(pinned))
  assert.ok(pinned.results.length >= 1, JSON.stringify(pinned))
  assert.ok(pinned.results.every((r) => r.version === 1), JSON.stringify(pinned.results))
  assert.ok(pinned.results[0].text.includes('seven days'), JSON.stringify(pinned.results[0]))
})

test('kb: keyword search ranks the matching chunk first', async () => {
  const kbId = await createKb()
  await addDoc(kbId, 'Capitals', 'The capital of France is Paris.')
  await addDoc(kbId, 'Refunds', V1_TEXT)
  authA()
  const res = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, {
      body: { query: 'capital France Paris' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.ok(body.results.length >= 1, JSON.stringify(body))
  assert.ok(body.results[0].text.includes('Paris'), JSON.stringify(body.results[0]))
  assert.ok(body.results[0].keywordScore >= 0.5, `keywordScore ${body.results[0].keywordScore}`)
})

test('kb: search on an empty KB is empty; search with no match is ungrounded', async () => {
  const kbId = await createKb()
  authA()
  const emptyRes = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, { body: { query: 'refund window' } }),
  )
  const empty = await readJson(emptyRes)
  assert.strictEqual(empty.empty, true)
  assert.strictEqual(empty.grounded, false)
  assert.deepStrictEqual(empty.results, [])
  // A chunk that scores 0.0 on the query vector and shares no keywords.
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId,
    userId: USER,
    knowledgeBaseId: kbId,
    documentKey: new ObjectId().toHexString(),
    version: 1,
    name: 'Refund Policy',
    source: { type: 'text', filename: 'Refund Policy' },
    preview: V1_TEXT.slice(0, 200),
    createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    knowledgeBaseId: kbId,
    documentId: docId.toHexString(),
    text: V1_TEXT,
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(1),
  })
  const noMatchRes = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, { body: { query: 'quantum entanglement' } }),
  )
  const noMatch = await readJson(noMatchRes)
  assert.strictEqual(noMatchRes.status, 200, JSON.stringify(noMatch))
  assert.strictEqual(noMatch.grounded, false)
  assert.deepStrictEqual(noMatch.results, [])
})

test('kb: grounded query answers with citations carrying the version', async () => {
  const kbId = await createKb()
  await addDoc(kbId, 'Refund Policy', V1_TEXT)
  authA()
  const res = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/query`, { body: { question: 'What is the refund window?' } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, true)
  assert.strictEqual(body.answer, 'TEST-LLM-ANSWER')
  assert.strictEqual(body.citations.length, 1)
  const citation = body.citations[0]
  assert.strictEqual(citation.documentName, 'Refund Policy')
  assert.strictEqual(citation.knowledgeBaseId, kbId)
  assert.strictEqual(citation.version, 1)
  assert.strictEqual(citation.chunkIndex, 0)
  assert.ok(citation.text.includes('seven days'), JSON.stringify(citation))
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 1)
  assert.ok(calls[0].system.includes('seven days'), 'the chunk was not passed to the model')
  assert.ok(calls[0].system.includes('version 1'), 'the citation version was not in the prompt')
})

test('kb: ungrounded query refuses plainly with no citations', async () => {
  const kbId = await createKb()
  const docId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: docId,
    userId: USER,
    knowledgeBaseId: kbId,
    documentKey: new ObjectId().toHexString(),
    version: 1,
    name: 'Refund Policy',
    source: { type: 'text', filename: 'Refund Policy' },
    preview: V1_TEXT.slice(0, 200),
    createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    knowledgeBaseId: kbId,
    documentId: docId.toHexString(),
    text: V1_TEXT,
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(1),
  })
  authA()
  const res = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/query`, { body: { question: 'What is quantum entanglement?' } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.grounded, false)
  assert.deepStrictEqual(body.citations, [])
  assert.ok(/do not contain an answer/i.test(body.answer), `refusal was not plain: ${body.answer}`)
})

test('kb: deleting a document removes all versions and chunks', async () => {
  const kbId = await createKb()
  const doc = await addDoc(kbId, 'Refund Policy', V1_TEXT)
  authA()
  await knowledge.PUT(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents/${doc.documentKey}`, {
      method: 'PUT',
      body: { text: V2_TEXT },
    }),
  )
  const del = await knowledge.DELETE(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents/${doc.documentKey}`, { method: 'DELETE' }),
  )
  const delBody = await readJson(del)
  assert.strictEqual(del.status, 200, JSON.stringify(delBody))
  assert.strictEqual(delBody.deletedVersions, 2)
  assert.ok(delBody.deletedChunks >= 2, JSON.stringify(delBody))
  const list = await knowledge.GET(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents?versions=all`, { method: 'GET' }),
  )
  assert.deepStrictEqual((await readJson(list)).documents, [])
  const search = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, { body: { query: 'refund window' } }),
  )
  assert.strictEqual((await readJson(search)).empty, true)
})

test('kb: deleting a KB removes its documents but not another KB’s', async () => {
  const kb1 = await createKb('Support Docs')
  await addDoc(kb1, 'Refund Policy', V1_TEXT)
  const kb2 = await createKb('Billing Docs')
  await addDoc(kb2, 'Pricing', 'The pro plan costs twenty dollars a month.')
  authA()
  const del = await knowledge.DELETE(
    req(`http://localhost:3000/api/knowledge/${kb1}`, { method: 'DELETE' }),
  )
  const delBody = await readJson(del)
  assert.strictEqual(del.status, 200, JSON.stringify(delBody))
  assert.strictEqual(delBody.deletedDocuments, 1)
  assert.ok(delBody.deletedChunks >= 1, JSON.stringify(delBody))
  const gone = await knowledge.GET(req(`http://localhost:3000/api/knowledge/${kb1}`, { method: 'GET' }))
  assert.strictEqual(gone.status, 404)
  const kept = await knowledge.GET(req(`http://localhost:3000/api/knowledge/${kb2}/documents`, { method: 'GET' }))
  assert.strictEqual((await readJson(kept)).documents.length, 1)
  const search = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kb2}/search`, { body: { query: 'pro plan price' } }),
  )
  const searchBody = await readJson(search)
  assert.ok(searchBody.results.length >= 1, JSON.stringify(searchBody))
  assert.ok(searchBody.results[0].text.includes('twenty dollars'), JSON.stringify(searchBody.results[0]))
})

test('kb: fetchUrlText strips HTML and rejects bad URLs', async () => {
  const html = await fetchUrlText(
    'https://example.com/policy',
    async () => ({
      status: 200,
      text: '<html><head><style>.x{color:red}</style></head><body><h1>Refund Policy</h1><p>The refund window is seven days.</p><script>evil()</script></body></html>',
    }),
  )
  assert.ok(html.includes('Refund Policy'), html)
  assert.ok(html.includes('seven days'), html)
  assert.ok(!html.includes('evil'), html)
  assert.ok(!html.includes('<p>'), html)
  await assert.rejects(fetchUrlText('https://example.com/missing', async () => ({ status: 404, text: 'nope' })), /HTTP 404/)
  await assert.rejects(fetchUrlText('ftp://example.com/x'), /http or https/)
  await assert.rejects(fetchUrlText('not a url'), /http or https/)
})

test('kb: URL document ingests through the store with a stub fetcher', async () => {
  const kb = await store.createKnowledgeBase(USER, { name: 'Web Docs' })
  const kbId = String(kb._id)
  const { document, chunks } = await store.addUrlDocument(
    USER,
    kbId,
    { name: 'Policy Page', url: 'https://example.com/policy' },
    async () => 'The refund window is seven days.',
  )
  assert.strictEqual(document.version, 1)
  assert.strictEqual(document.source.type, 'url')
  assert.strictEqual(document.source.url, 'https://example.com/policy')
  assert.ok(chunks >= 1)
  const docs = await store.listDocuments(USER, kbId)
  assert.strictEqual(docs.length, 1)
  assert.strictEqual(docs[0].name, 'Policy Page')
})

test('kb: handler rejects an invalid document URL with 400', async () => {
  const kbId = await createKb()
  authA()
  const res = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents`, {
      body: { name: 'Bad', url: 'not a url' },
    }),
  )
  assert.strictEqual(res.status, 400, JSON.stringify(await readJson(res)))
})

test('rag node: resolveRagKbScope reads knowledgeBaseId + kbVersion', async () => {
  const node = (config) => ({ id: 'r', name: 'Retrieve', type: 'rag', description: '', config, position: { x: 0, y: 0 } })
  assert.strictEqual(resolveRagKbScope(node({})), undefined)
  assert.deepStrictEqual(resolveRagKbScope(node({ knowledgeBaseId: 'abc123', kbVersion: 2 })), {
    knowledgeBaseId: 'abc123',
    version: 2,
  })
  assert.deepStrictEqual(resolveRagKbScope(node({ knowledgeBaseId: 'abc123' })), {
    knowledgeBaseId: 'abc123',
    version: 'latest',
  })
  assert.deepStrictEqual(resolveRagKbScope(node({ knowledgeBaseId: 'abc123', kbVersion: 'latest' })), {
    knowledgeBaseId: 'abc123',
    version: 'latest',
  })
})

test('rag node: pinned version 1 retrieves v1 text, latest retrieves v2 text', async () => {
  const kb = await store.createKnowledgeBase(USER, { name: 'Support' })
  const kbId = String(kb._id)
  const { document } = await store.addDocument(USER, kbId, { name: 'Refund Policy', text: V1_TEXT })
  await store.editDocument(USER, kbId, document.documentKey, { text: V2_TEXT })

  const node = (version) => ({
    id: 'r',
    name: 'Retrieve',
    type: 'rag',
    description: '',
    config: { knowledgeBaseId: kbId, kbVersion: version },
    position: { x: 0, y: 0 },
  })

  const pinned = await runWorkflowNode({
    node: node(1),
    userId: USER,
    input: 'What is the refund window?',
    originalInput: 'What is the refund window?',
  })
  assert.strictEqual(pinned.ok, true, JSON.stringify(pinned))
  assert.ok(pinned.state.includes('seven days'), `pinned state: ${pinned.state}`)
  assert.ok(!pinned.state.includes('thirty days'), `pinned state leaked v2: ${pinned.state}`)
  assert.strictEqual(pinned.sources.length, 1)
  assert.strictEqual(pinned.sources[0].version, 1)
  assert.strictEqual(pinned.sources[0].documentName, 'Refund Policy')

  const latest = await runWorkflowNode({
    node: node('latest'),
    userId: USER,
    input: 'What is the refund window?',
    originalInput: 'What is the refund window?',
  })
  assert.strictEqual(latest.ok, true, JSON.stringify(latest))
  assert.ok(latest.state.includes('thirty days'), `latest state: ${latest.state}`)
  assert.ok(!latest.state.includes('seven days'), `latest state leaked v1: ${latest.state}`)
  assert.strictEqual(latest.sources[0].version, 2)
})

test('rag node: a KB scope never searches another KB’s documents', async () => {
  const kb1 = await store.createKnowledgeBase(USER, { name: 'Support' })
  const kb2 = await store.createKnowledgeBase(USER, { name: 'Billing' })
  const { document: doc2 } = await store.addDocument(USER, String(kb2._id), {
    name: 'Pricing',
    text: 'The pro plan costs twenty dollars a month.',
  })
  await store.addDocument(USER, String(kb1._id), { name: 'Refunds', text: V1_TEXT })
  // Make only the KB2 chunk match the query vector (basis 1): if the
  // KB1-scoped node leaked into the whole base it would ground on it.
  await dbFake.__db
    .collection('rag_chunks')
    .updateOne({ documentId: String(doc2._id) }, { $set: { embedding: embeddingsFake.__basisVector(1) } })
  embeddingsFake.__setQueryVector(embeddingsFake.__basisVector(1))
  const node = (kbId) => ({
    id: 'r',
    name: 'Retrieve',
    type: 'rag',
    description: '',
    config: { knowledgeBaseId: kbId },
    position: { x: 0, y: 0 },
  })
  const scopedToKb1 = await runWorkflowNode({
    node: node(String(kb1._id)),
    userId: USER,
    input: 'What does the pro plan cost?',
    originalInput: 'What does the pro plan cost?',
  })
  // KB1 holds documents but none matches: honest refusal, no leak.
  assert.strictEqual(scopedToKb1.ok, false, JSON.stringify(scopedToKb1))
  assert.ok(!scopedToKb1.state.includes('twenty dollars'), `leaked across KBs: ${scopedToKb1.state}`)
  // Same query scoped to KB2 grounds on the pricing chunk.
  const scopedToKb2 = await runWorkflowNode({
    node: node(String(kb2._id)),
    userId: USER,
    input: 'What does the pro plan cost?',
    originalInput: 'What does the pro plan cost?',
  })
  assert.strictEqual(scopedToKb2.ok, true, JSON.stringify(scopedToKb2))
  assert.ok(scopedToKb2.state.includes('twenty dollars'), `KB2 state: ${scopedToKb2.state}`)
})
