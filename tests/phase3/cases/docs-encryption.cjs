/**
 * Documents-encrypted-at-rest integration tests (docs-encryption, Lane E).
 *
 * Proves the merged behaviour end to end through the phase-3 require hook
 * (fake DB, fake JWT, fake LLM, fake embeddings) — no live server, no
 * live provider, no network. ENCRYPTION_KEY is set by run.cjs before any
 * module is required ('phase3-test-value' unless already set).
 *
 * What each case proves (contract §5, Lane E):
 *  (1) stored chunk text is ciphertext (read the raw fake-DB row);
 *  (2) upload -> retrieve -> answer end to end (store + searchChunks +
 *      answerKbQuestion with fakes — the answer still comes from the doc);
 *  (3) old plaintext rows still read (dual-read);
 *  (4) keyword search still finds chunks by keyword after encryption;
 *  (5) preview is ciphertext at rest and plaintext on read;
 *  (6) deletes remove document rows + all chunks;
 *  (7) a tampered ciphertext errors honestly on read, never silently
 *      returns ciphertext as text;
 *  (8) reindex re-embeds encrypted chunks without rewriting their text;
 *  (9) the migration script's crypto agrees exactly with chunkCrypto
 *      (the script mirrors the cipher, so parity is proven, not assumed).
 *
 * Lane note: cases 1, 5 and the read-path halves of 7 exercise the
 * write/read paths owned by Lanes B (store) / A (vector leg) / D
 * (keyword leg). On the frozen foundation base those lanes are not
 * present yet, so those assertions fail there and pass once the lanes
 * land; cases 2, 3, 4, 6, 8 and 9 are lane-independent and pass on the
 * base. See the lane-E report for the per-case status.
 */
'use strict'

const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const llmFake = require('../fakes/llm.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')
const knowledge = require('@/app/api/knowledge/handler')
const store = require('@/lib/knowledge/store')
const vectorStore = require('@/lib/rag/vectorStore')
const { answerKbQuestion } = require('@/lib/knowledge/answer')
const { runReindexJob } = require('@/lib/rag/reindexJobs')
const chunkCrypto = require('@/lib/rag/chunkCrypto')

const { encryptChunkText, decryptChunkText, isEncryptedText } = chunkCrypto

const USER = jwtFake.USER_A_ID

const V1_TEXT = 'The refund window is seven days.'
// Merge round: preview ellipsis only when the text was actually
// truncated — V1_TEXT is short, so its preview is the text itself.
const V1_PREVIEW = V1_TEXT
const PARIS_TEXT = 'The capital of France is Paris.'

function authA() {
  jwtFake.__setToken('tok-user-a')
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

async function rawChunks() {
  return dbFake.__db.collection('rag_chunks').find({}).toArray()
}

async function rawDocuments() {
  return dbFake.__db.collection('rag_documents').find({}).toArray()
}

function tamper(ciphertext) {
  const last = ciphertext[ciphertext.length - 1]
  return ciphertext.slice(0, -1) + (last === '0' ? '1' : '0')
}

test('docs-encryption: stored chunk text is ciphertext, not plaintext', async () => {
  const kb = await store.createKnowledgeBase(USER, { name: 'Support Docs' })
  const kbId = String(kb._id)
  const { document, chunks } = await store.addDocument(USER, kbId, { name: 'Refund Policy', text: V1_TEXT })
  assert.strictEqual(document.version, 1)
  assert.ok(chunks >= 1)

  const rows = await rawChunks()
  assert.strictEqual(rows.length, 1, `expected 1 chunk row, got ${rows.length}`)
  const row = rows[0]
  assert.notStrictEqual(row.text, V1_TEXT, 'stored chunk text must not be the plaintext')
  assert.strictEqual(isEncryptedText(row.text), true, 'stored chunk text must be detected as ciphertext')
  assert.strictEqual(decryptChunkText(row.text), V1_TEXT, 'stored chunk text must decrypt to the original text')
  assert.ok(Array.isArray(row.tokenHashes) && row.tokenHashes.length > 0, 'chunk row must carry tokenHashes')
  for (const hash of row.tokenHashes) {
    assert.match(hash, /^[0-9a-f]{64}$/, 'each token hash must be 64 hex chars')
  }
})

test('docs-encryption: upload -> retrieve -> answer end to end', async () => {
  const kb = await store.createKnowledgeBase(USER, { name: 'Support Docs' })
  const kbId = String(kb._id)
  await store.addDocument(USER, kbId, { name: 'Refund Policy', text: V1_TEXT })

  // Retrieve: the vector leg returns the document's text.
  const { hits } = await vectorStore.searchChunks({
    userId: USER,
    queryVector: embeddingsFake.__basisVector(0),
    topK: 3,
  })
  assert.strictEqual(hits.length, 1, `expected 1 hit, got ${hits.length}`)
  assert.ok(hits[0].text.includes('seven days'), `hit text: ${hits[0].text}`)

  // Answer: the answer still comes from the document, with a citation.
  const answered = await answerKbQuestion({
    userId: USER,
    knowledgeBaseId: kbId,
    question: 'What is the refund window?',
  })
  assert.strictEqual(answered.grounded, true, JSON.stringify(answered))
  assert.strictEqual(answered.answer, 'TEST-LLM-ANSWER')
  assert.strictEqual(answered.citations.length, 1)
  assert.ok(answered.citations[0].text.includes('seven days'), JSON.stringify(answered.citations[0]))
  const calls = llmFake.__calls()
  assert.strictEqual(calls.length, 1)
  assert.ok(calls[0].system.includes('seven days'), 'the chunk was not passed to the model')
})

test('docs-encryption: old plaintext rows still read (dual-read)', async () => {
  // A pre-fix row: plaintext text, no tokenHashes, written directly.
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: 'doc-legacy',
    text: V1_TEXT,
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  const { hits } = await vectorStore.searchChunks({
    userId: USER,
    queryVector: embeddingsFake.__basisVector(0),
    topK: 3,
  })
  assert.strictEqual(hits.length, 1, `expected 1 hit, got ${hits.length}`)
  assert.strictEqual(hits[0].text, V1_TEXT, 'a plaintext row must come back as its plaintext')
  assert.strictEqual(decryptChunkText(V1_TEXT), V1_TEXT, 'dual-read must pass plaintext through untouched')
})

test('docs-encryption: keyword search still finds chunks by keyword after encryption', async () => {
  const kbId = await createKb()
  authA()
  const add = async (name, text) => {
    const res = await knowledge.POST(
      req(`http://localhost:3000/api/knowledge/${kbId}/documents`, { body: { name, text } }),
    )
    assert.strictEqual(res.status, 201, JSON.stringify(await readJson(res)))
  }
  await add('Capitals', PARIS_TEXT)
  await add('Refunds', V1_TEXT)

  const res = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, { body: { query: 'capital France Paris' } }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.ok(body.results.length >= 1, JSON.stringify(body))
  assert.ok(body.results[0].text.includes('Paris'), JSON.stringify(body.results[0]))
  assert.ok(body.results[0].keywordScore >= 0.5, `keywordScore ${body.results[0].keywordScore}`)
})

test('docs-encryption: preview is ciphertext at rest and plaintext on read', async () => {
  const kb = await store.createKnowledgeBase(USER, { name: 'Support Docs' })
  const kbId = String(kb._id)
  await store.addDocument(USER, kbId, { name: 'Refund Policy', text: V1_TEXT })

  const rows = await rawDocuments()
  assert.strictEqual(rows.length, 1, `expected 1 document row, got ${rows.length}`)
  assert.notStrictEqual(rows[0].preview, V1_PREVIEW, 'stored preview must not be the plaintext')
  assert.strictEqual(isEncryptedText(rows[0].preview), true, 'stored preview must be detected as ciphertext')
  assert.strictEqual(decryptChunkText(rows[0].preview), V1_PREVIEW, 'stored preview must decrypt to the original preview')

  const docs = await store.listDocuments(USER, kbId)
  assert.strictEqual(docs.length, 1)
  assert.strictEqual(docs[0].preview, V1_PREVIEW, 'preview on read must be the plaintext')
})

test('docs-encryption: deleting a document removes document rows and all chunks', async () => {
  const kb = await store.createKnowledgeBase(USER, { name: 'Support Docs' })
  const kbId = String(kb._id)
  const { document } = await store.addDocument(USER, kbId, { name: 'Refund Policy', text: V1_TEXT })
  await store.editDocument(USER, kbId, document.documentKey, {
    text: 'The refund window is thirty days.',
  })

  const deleted = await store.deleteDocument(USER, kbId, document.documentKey)
  assert.strictEqual(deleted.deleted, true)
  assert.strictEqual(deleted.deletedVersions, 2, JSON.stringify(deleted))
  assert.ok(deleted.deletedChunks >= 2, JSON.stringify(deleted))

  const docRows = await dbFake.__db
    .collection('rag_documents')
    .find({ documentKey: document.documentKey })
    .toArray()
  assert.deepStrictEqual(docRows, [], 'no document rows may survive the delete')
  const chunkRows = await dbFake.__db
    .collection('rag_chunks')
    .find({ documentKey: document.documentKey })
    .toArray()
  assert.deepStrictEqual(chunkRows, [], 'no chunk rows may survive the delete')

  authA()
  const search = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/search`, { body: { query: 'refund window' } }),
  )
  assert.strictEqual((await readJson(search)).empty, true)
})

test('docs-encryption: a tampered ciphertext errors honestly on read', async () => {
  // Direct dual-read: a format-matching value that fails authentication throws.
  const tamperedDirect = tamper(encryptChunkText('Tamper-evident content.'))
  assert.strictEqual(isEncryptedText(tamperedDirect), true, 'tampered value still looks like ciphertext')
  assert.throws(() => decryptChunkText(tamperedDirect), 'authentication failure must throw')

  // Chunk read path: a tampered chunk row must throw on retrieval, never
  // be served as if its ciphertext were text.
  const tamperedChunk = tamper(encryptChunkText(V1_TEXT))
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: 'doc-tampered',
    text: tamperedChunk,
    chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  await assert.rejects(
    vectorStore.searchChunks({ userId: USER, queryVector: embeddingsFake.__basisVector(0), topK: 3 }),
    'searching a tampered chunk must reject',
  )

  // Preview read path: a tampered preview must throw on read as well.
  const kb = await store.createKnowledgeBase(USER, { name: 'Support Docs' })
  const kbId = String(kb._id)
  const tamperedPreview = tamper(encryptChunkText(V1_PREVIEW))
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: new ObjectId(),
    userId: USER,
    knowledgeBaseId: kbId,
    documentKey: new ObjectId().toHexString(),
    version: 1,
    name: 'Refund Policy',
    source: { type: 'text', filename: 'Refund Policy' },
    preview: tamperedPreview,
    createdAt: new Date(),
  })
  await assert.rejects(
    store.listDocuments(USER, kbId),
    'reading a tampered preview must reject',
  )
})

test('docs-encryption: reindex re-embeds encrypted chunks without rewriting their text', async () => {
  const cipher = encryptChunkText(V1_TEXT)
  const e0 = embeddingsFake.__basisVector(0)
  const e1 = embeddingsFake.__basisVector(1)
  // One encrypted chunk and one pre-fix plaintext chunk, both carrying a
  // stale (basis-1) embedding so the re-embed is observable.
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: 'doc-enc',
    text: cipher,
    chunkIndex: 0,
    embedding: e1,
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER,
    documentId: 'doc-plain',
    text: V1_TEXT,
    chunkIndex: 0,
    embedding: e1,
  })
  const jobId = new ObjectId()
  await dbFake.__db.collection('rag_reindex_jobs').insertOne({
    _id: jobId,
    userId: USER,
    status: 'running',
    total: 2,
    reindexed: 0,
    failed: 0,
    error: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    finishedAt: null,
  })

  await runReindexJob(jobId.toHexString(), USER)

  const job = await dbFake.__db.collection('rag_reindex_jobs').findOne({ _id: jobId })
  assert.strictEqual(job.status, 'completed', JSON.stringify(job))
  assert.strictEqual(job.reindexed, 2, JSON.stringify(job))
  assert.strictEqual(job.failed, 0, JSON.stringify(job))

  const rows = await rawChunks()
  assert.strictEqual(rows.length, 2)
  const encryptedRow = rows.find((r) => r.documentId === 'doc-enc')
  const plainRow = rows.find((r) => r.documentId === 'doc-plain')
  assert.deepStrictEqual(encryptedRow.embedding, e0, 'the encrypted chunk must be re-embedded')
  assert.deepStrictEqual(plainRow.embedding, e0, 'the plaintext chunk must be re-embedded')
  assert.strictEqual(encryptedRow.text, cipher, 'reindex must never rewrite chunk text (no re-encryption)')
  assert.strictEqual(plainRow.text, V1_TEXT, 'reindex must leave a plaintext row untouched')
})

test('docs-encryption: migration script crypto agrees with chunkCrypto', async () => {
  // The migration script (scripts/migrate-doc-chunks.mjs) mirrors the v2
  // cipher instead of importing it — this parity case proves the mirror,
  // so a row the script writes is a row the app can read, and vice versa.
  const scriptPath = path.join(__dirname, '..', '..', '..', 'scripts', 'migrate-doc-chunks.mjs')
  const script = await import(pathToFileURL(scriptPath).href)

  const texts = [
    'The refund window is seven days.',
    'Line one\nLine two: with colons: and more: text',
    'x'.repeat(500),
  ]
  for (const text of texts) {
    // Script encrypts, app decrypts — and the other way round.
    assert.strictEqual(decryptChunkText(script.encryptChunkText(text)), text, 'app must read script ciphertext')
    assert.strictEqual(script.decryptChunkText(encryptChunkText(text)), text, 'script must read app ciphertext')
    assert.strictEqual(script.isEncryptedText(encryptChunkText(text)), true, 'script must detect app ciphertext')
    assert.strictEqual(isEncryptedText(script.encryptChunkText(text)), true, 'app must detect script ciphertext')
    assert.deepStrictEqual(script.hashChunkTokens(text), chunkCrypto.hashChunkTokens(text), 'token hashes must agree')
    assert.deepStrictEqual(script.tokenize(text), chunkCrypto.tokenize(text), 'tokenizers must agree')
  }
  // Empty-plaintext edge (foundation behaviour, agreed by both): encrypt('')
  // yields a v2 payload with an EMPTY ciphertext part, which the strict
  // detector (parts[4] must be non-empty) does not count as ciphertext —
  // so decryptChunkText passes it through instead of round-tripping it.
  // The script mirrors the app exactly here (same shape, same verdict);
  // it is unreachable in practice (chunkText never yields an empty chunk,
  // assertDocumentText rejects empty text, previews are never empty).
  const emptyAppCipher = encryptChunkText('')
  const emptyScriptCipher = script.encryptChunkText('')
  assert.strictEqual(emptyAppCipher.split(':').length, 5, 'app empty ciphertext must still be 5-part v2')
  assert.strictEqual(emptyScriptCipher.split(':').length, 5, 'script empty ciphertext must still be 5-part v2')
  assert.strictEqual(isEncryptedText(emptyAppCipher), false, 'app detector must reject its own empty ciphertext')
  assert.strictEqual(script.isEncryptedText(emptyScriptCipher), false, 'script detector must reject its own empty ciphertext')
  assert.strictEqual(script.isEncryptedText(emptyAppCipher), false, 'script detector must agree on the app empty ciphertext')
  assert.strictEqual(isEncryptedText(emptyScriptCipher), false, 'app detector must agree on the script empty ciphertext')
  // Detection agrees on plaintext too — nothing that is not ciphertext counts.
  for (const value of ['hello world', 'a:b:c', 'v2:not-hex', V1_TEXT]) {
    assert.strictEqual(script.isEncryptedText(value), false, JSON.stringify(value))
    assert.strictEqual(isEncryptedText(value), false, JSON.stringify(value))
  }
})
