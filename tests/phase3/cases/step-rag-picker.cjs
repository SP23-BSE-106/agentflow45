/**
 * Step-data-access M8 (Lane C): RAG document picker + 'default' poison fix.
 *
 * Fixed behaviour under test:
 * - A RAG node whose stored config carries `ragIndex: 'default'` (the value
 *   the old panel wrote for "All your files") searches the whole base
 *   instead of treating 'default' as a literal document id and returning
 *   zero hits. Same for the store-level guard in `searchChunks`.
 * - A RAG node with a real picked `documentId` still scopes retrieval to
 *   that one document only.
 * - `GET /api/rag/upload` (the list endpoint the new panel picker reads —
 *   no new endpoint was added) returns the user's documents with id/name.
 *
 * Runs against the in-memory fake DB (exact cosine path) with fixed
 * 384-dimension vectors from the embeddings fake, so similarities are
 * exact: a chunk on the query vector scores 1.0, an orthogonal chunk 0.0.
 * No live embedding model is downloaded here.
 *
 * Registration (run.cjs — NOT edited by this lane; merge step adds it):
 *   require('./cases/step-rag-picker.cjs')
 * after the existing `require('./cases/rag.cjs')` line.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const vectorStore = require('@/lib/rag/vectorStore')
const { runWorkflowNode } = require('@/lib/workflow/nodeRunner')
const upload = require('@/app/api/rag/upload/handler')

const DOC_A_ID = '111111111111111111111111'
const DOC_B_ID = '222222222222222222222222'

async function seedChunk(text, vector, documentId) {
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: jwtFake.USER_A_ID,
    documentId,
    text,
    chunkIndex: 0,
    embedding: vector,
  })
}

async function seedDocument(id, name) {
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: id,
    userId: jwtFake.USER_A_ID,
    name,
    preview: 'preview...',
    createdAt: new Date('2026-11-24T00:00:00.000Z'),
  })
}

function ragNode(config) {
  return { id: 'n-rag', name: 'RAG', type: 'rag', config }
}

test('step-rag: searchChunks with documentId "default" searches the whole base', async () => {
  const e0 = embeddingsFake.__basisVector(0)
  await seedChunk('The refund window is seven days.', e0, DOC_A_ID)
  await seedChunk('Returns are free within thirty days.', e0, DOC_B_ID)
  const { hits } = await vectorStore.searchChunks({
    userId: jwtFake.USER_A_ID,
    queryVector: e0,
    topK: 10,
    documentId: 'default',
  })
  assert.strictEqual(hits.length, 2, `expected 2 whole-base hits, got ${hits.length}`)
})

test('step-rag: searchChunks with documentId "all" searches the whole base', async () => {
  const e0 = embeddingsFake.__basisVector(0)
  await seedChunk('The refund window is seven days.', e0, DOC_A_ID)
  await seedChunk('Returns are free within thirty days.', e0, DOC_B_ID)
  const { hits } = await vectorStore.searchChunks({
    userId: jwtFake.USER_A_ID,
    queryVector: e0,
    topK: 10,
    documentId: 'all',
  })
  assert.strictEqual(hits.length, 2, `expected 2 whole-base hits, got ${hits.length}`)
})

test('step-rag: searchChunks with a real documentId still scopes to that document', async () => {
  const e0 = embeddingsFake.__basisVector(0)
  await seedChunk('The refund window is seven days.', e0, DOC_A_ID)
  await seedChunk('Returns are free within thirty days.', e0, DOC_B_ID)
  const { hits } = await vectorStore.searchChunks({
    userId: jwtFake.USER_A_ID,
    queryVector: e0,
    topK: 10,
    documentId: DOC_A_ID,
  })
  assert.strictEqual(hits.length, 1, `expected 1 scoped hit, got ${hits.length}`)
  assert.ok(hits[0].text.includes('seven days'), `scoped hit was the wrong document: ${hits[0].text}`)
})

test('step-rag: rag node with ragIndex "default" returns a grounded answer', async () => {
  const e0 = embeddingsFake.__basisVector(0)
  await seedChunk('The refund window is seven days.', e0, DOC_A_ID)
  const result = await runWorkflowNode({
    node: ragNode({ ragIndex: 'default', topK: 3 }),
    userId: jwtFake.USER_A_ID,
    input: 'What is the refund window?',
    originalInput: 'What is the refund window?',
    topK: 3,
  })
  assert.strictEqual(result.ok, true, `rag node with ragIndex 'default' failed: ${result.error || result.summary}`)
  assert.ok(result.state.includes('seven days'), `grounded answer missing the chunk text: ${result.state}`)
})

test('step-rag: rag node with a picked documentId answers only from that document', async () => {
  const e0 = embeddingsFake.__basisVector(0)
  const e1 = embeddingsFake.__basisVector(1)
  await seedChunk('The refund window is seven days.', e0, DOC_A_ID)
  await seedChunk('Returns are free within thirty days.', e1, DOC_B_ID)
  const result = await runWorkflowNode({
    node: ragNode({ documentId: DOC_A_ID, topK: 3 }),
    userId: jwtFake.USER_A_ID,
    input: 'What is the refund window?',
    originalInput: 'What is the refund window?',
    topK: 3,
  })
  assert.strictEqual(result.ok, true, `scoped rag node failed: ${result.error || result.summary}`)
  assert.ok(result.state.includes('seven days'), `scoped answer missing its document: ${result.state}`)
  assert.ok(!result.state.includes('Returns are free'), `scoped answer leaked the other document: ${result.state}`)
})

test('step-rag: selected documentIds limit the RAG node to the checked files', async () => {
  const e0 = embeddingsFake.__basisVector(0)
  await seedChunk('The refund window is seven days.', e0, DOC_A_ID)
  await seedChunk('Returns are free within thirty days.', e0, DOC_B_ID)
  await seedChunk('The shipping fee is five dollars.', e0, '333333333333333333333333')
  const result = await runWorkflowNode({
    node: ragNode({ documentIds: [DOC_A_ID, DOC_B_ID], topK: 3 }),
    userId: jwtFake.USER_A_ID,
    input: 'What are the refund and return policies?',
    originalInput: 'What are the refund and return policies?',
    topK: 3,
  })
  assert.strictEqual(result.ok, true, `selected files RAG node failed: ${result.error || result.summary}`)
  assert.ok(result.state.includes('seven days'), `first selected file missing: ${result.state}`)
  assert.ok(result.state.includes('thirty days'), `second selected file missing: ${result.state}`)
  assert.ok(!result.state.includes('five dollars'), `unselected file leaked into results: ${result.state}`)
})

test('step-rag: an explicit empty documentIds list does not search the whole base', async () => {
  await seedChunk('The refund window is seven days.', embeddingsFake.__basisVector(0), DOC_A_ID)
  const result = await runWorkflowNode({
    node: ragNode({ documentIds: [], topK: 3 }),
    userId: jwtFake.USER_A_ID,
    input: 'What is the refund window?',
    originalInput: 'What is the refund window?',
    topK: 3,
  })
  assert.ok(!result.state.includes('seven days'), `empty selection leaked a file: ${result.state}`)
})

test('step-rag: GET /api/rag/upload lists documents for the picker', async () => {
  jwtFake.__setToken('tok-user-a')
  await seedDocument(DOC_A_ID, 'Refund policy.txt')
  await seedChunk('The refund window is seven days.', embeddingsFake.__basisVector(0), DOC_A_ID)
  const res = await upload.GET(req('http://localhost:3000/api/rag/upload', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, `list failed: ${res.status} ${JSON.stringify(body)}`)
  assert.ok(Array.isArray(body.documents), `expected a documents array: ${JSON.stringify(body)}`)
  assert.strictEqual(body.documents.length, 1, `expected 1 document, got ${body.documents.length}`)
  assert.strictEqual(body.documents[0].id, DOC_A_ID, `listed id mismatch: ${body.documents[0].id}`)
  assert.strictEqual(body.documents[0].name, 'Refund policy.txt', `listed name mismatch: ${body.documents[0].name}`)
  assert.strictEqual(body.documents[0].chunks, 1, `listed chunk count mismatch: ${body.documents[0].chunks}`)
})
