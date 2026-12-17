/**
 * RAG & Files honesty tests (Lane 4/7, full-app audit-fix round).
 *
 * Each case pins one silent-wrong-behaviour bug found in the audit:
 *  - binary/PDF bytes renamed to .txt were ingested as garbage chunks
 *    (extension-only check, no content sniffing);
 *  - a .pdf that is not a PDF, invalid .json, and a scanned (image-only)
 *    PDF must fail plainly, never become an empty/garbage "ready" doc;
 *  - duplicate uploads were silent (now surfaced in the response);
 *  - DELETE of a missing/other-user document deleted chunks before
 *    checking the document existed;
 *  - /api/rag/query said "No documents uploaded yet" even when documents
 *    existed but nothing matched (searchChunks pre-filters by grounding,
 *    so the no-relevant branch was dead);
 *  - non-string question/query crashed with a 500 instead of a 400;
 *  - /api/rag/status returned ciphertext slices as sample chunk "text";
 *  - reindex reported status "completed" even when every chunk failed,
 *    one empty/corrupt chunk poisoned its whole page, and an invalid
 *    jobId silently returned the most recent job instead;
 *  - the knowledge-base API bypassed the 25-document Free cap that the
 *    uploader enforces (same rag_documents collection, no gate);
 *  - chunking must not silently drop the tail of a long document.
 *
 * Runs on the phase-3 fakes (fake DB/JWT/embeddings/LLM) — no live calls,
 * no real user data.
 */
'use strict'

const { test, req, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const upload = require('@/app/api/rag/upload/handler')
const query = require('@/app/api/rag/query/handler')
const chat = require('@/app/api/rag/chat/handler')
const status = require('@/app/api/rag/status/handler')
const knowledge = require('@/app/api/knowledge/handler')
const { runReindexJob, getReindexJob } = require('@/lib/rag/reindexJobs')
const { chunkText } = require('@/lib/rag/chunker')
const { encryptChunkText } = require('@/lib/rag/chunkCrypto')

// The phase-3 fake DB has no insertMany (which is why the upload handler
// had no tests); shim it on the fake's prototype, test-locally only.
{
  const proto = Object.getPrototypeOf(dbFake.__db.collection('__shim__'))
  if (typeof proto.insertMany !== 'function') {
    proto.insertMany = async function insertMany(docs) {
      const insertedIds = {}
      for (const [i, doc] of docs.entries()) {
        const { insertedId } = await this.insertOne(doc)
        insertedIds[i] = insertedId
      }
      return { acknowledged: true, insertedCount: docs.length, insertedIds }
    }
  }
}

const USER = jwtFake.USER_A_ID
const OTHER = jwtFake.USER_B_ID

function authA() {
  jwtFake.__setToken('tok-user-a')
}

function uploadReq(fileName, content, type = 'text/plain') {
  const form = new FormData()
  form.append('file', new File([content], fileName, { type }))
  form.append('name', fileName)
  return new Request('http://localhost:3000/api/rag/upload', { method: 'POST', body: form })
}

async function docRows() {
  return dbFake.__db.collection('rag_documents').find({}).toArray()
}
async function chunkRows() {
  return dbFake.__db.collection('rag_chunks').find({}).toArray()
}

test('rag-honesty: PDF bytes renamed to .txt are refused, nothing stored', async () => {
  authA()
  const pdfBytes = Buffer.concat([
    Buffer.from('%PDF-1.7\n'),
    Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]),
    Buffer.from('\nstartxref\n12345\n%%EOF'),
  ])
  const res = await upload.POST(uploadReq('policy.txt', pdfBytes))
  const body = await readJson(res)
  assert.ok(res.status === 415 || res.status === 422, `expected refusal, got ${res.status} ${JSON.stringify(body)}`)
  assert.strictEqual((await docRows()).length, 0, 'no document row may be stored')
  assert.strictEqual((await chunkRows()).length, 0, 'no chunks may be stored')
})

test('rag-honesty: binary garbage renamed to .md is refused, nothing stored', async () => {
  authA()
  const bin = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 37) % 256))
  const res = await upload.POST(uploadReq('notes.md', bin))
  assert.ok(res.status === 415 || res.status === 422, `expected refusal, got ${res.status}`)
  assert.strictEqual((await docRows()).length, 0)
  assert.strictEqual((await chunkRows()).length, 0)
})

test('rag-honesty: a .pdf that is not a PDF is refused plainly', async () => {
  authA()
  const res = await upload.POST(uploadReq('fake.pdf', 'just some plain text, not a pdf at all', 'application/pdf'))
  const body = await readJson(res)
  assert.ok(res.status === 415 || res.status === 422, `expected refusal, got ${res.status} ${JSON.stringify(body)}`)
  assert.strictEqual((await docRows()).length, 0)
})

test('rag-honesty: invalid JSON in a .json upload is refused plainly', async () => {
  authA()
  const res = await upload.POST(uploadReq('data.json', '{not valid json,,,', 'application/json'))
  const body = await readJson(res)
  assert.strictEqual(res.status, 400, JSON.stringify(body))
  assert.match(String(body.error), /json/i)
  assert.strictEqual((await docRows()).length, 0)
})

test('rag-honesty: valid txt/json/csv still upload and store encrypted chunks', async () => {
  authA()
  for (const [name, content] of [
    ['a.txt', 'The refund window is seven days for every order.'],
    ['b.json', JSON.stringify({ refundDays: 7, policy: 'seven days' })],
    ['c.csv', 'item,days\nrefund,7\n'],
  ]) {
    const res = await upload.POST(uploadReq(name, content))
    const body = await readJson(res)
    assert.strictEqual(res.status, 200, `${name}: ${JSON.stringify(body)}`)
    assert.ok(body.totalChunks >= 1)
  }
  assert.strictEqual((await docRows()).length, 3)
  for (const row of await chunkRows()) {
    assert.ok(!String(row.text).includes('refund window is seven'), 'chunk text must be ciphertext at rest')
  }
})

test('rag-honesty: duplicate upload is surfaced, not silent', async () => {
  authA()
  const text = 'Duplicate detection document body with enough words to chunk.'
  const first = await upload.POST(uploadReq('dup.txt', text))
  const firstBody = await readJson(first)
  assert.strictEqual(first.status, 200, JSON.stringify(firstBody))
  const second = await upload.POST(uploadReq('dup-copy.txt', text))
  const secondBody = await readJson(second)
  assert.strictEqual(second.status, 200, JSON.stringify(secondBody))
  assert.strictEqual(secondBody.duplicate, true, `duplicate not surfaced: ${JSON.stringify(secondBody)}`)
  assert.strictEqual(secondBody.duplicateOf, firstBody.documentId)
})

test('rag-honesty: chunk cap and size cap are enforced server-side', async () => {
  authA()
  // >500 chunks of real text (chunkSize 500, overlap 50 -> ~450 new chars each)
  const long = 'word '.repeat(60_000)
  const res = await upload.POST(uploadReq('long.txt', long))
  const body = await readJson(res)
  assert.strictEqual(res.status, 413, JSON.stringify(body))
  assert.match(String(body.error), /500/)
  assert.strictEqual((await docRows()).length, 0, 'capped upload must store nothing')

  const huge = 'x'.repeat(20 * 1024 * 1024 + 1)
  const res2 = await upload.POST(uploadReq('huge.txt', huge))
  assert.strictEqual(res2.status, 413)
  assert.strictEqual((await docRows()).length, 0)
})

test('rag-honesty: chunking never drops the tail of a long document', async () => {
  const tail = 'TAILMARKER-UNIQUE-END'
  const text = `${'Sentence number one is here. '.repeat(400)}${tail}`
  const chunks = chunkText(text, { chunkSize: 500, overlap: 50 })
  assert.ok(chunks.length > 5)
  assert.ok(chunks[chunks.length - 1].includes(tail), 'last chunk must contain the document tail')
  // Boundary-less text (no spaces/periods) must also keep its tail.
  const solid = `${'x'.repeat(4321)}${tail}`
  const solidChunks = chunkText(solid, { chunkSize: 500, overlap: 50 })
  assert.ok(solidChunks[solidChunks.length - 1].includes(tail), 'boundary-less tail dropped')
})

test('rag-honesty: delete removes doc+chunks; other user and missing doc delete nothing', async () => {
  authA()
  const res = await upload.POST(uploadReq('mine.txt', 'My private document about refunds and returns.'))
  const { documentId } = await readJson(res)
  assert.strictEqual(res.status, 200)
  assert.ok((await chunkRows()).length >= 1)

  // Another user cannot delete it, and the attempt must not remove chunks.
  jwtFake.__setToken('tok-user-b')
  const foreign = await upload.DELETE(
    req('http://localhost:3000/api/rag/upload', { method: 'DELETE', body: { documentId } }),
  )
  assert.strictEqual(foreign.status, 404)
  assert.strictEqual((await docRows()).length, 1, 'foreign delete removed the document')
  assert.ok((await chunkRows()).length >= 1, 'foreign delete removed chunks')

  // Owner delete is the one true delete: row and chunks both gone.
  authA()
  const del = await upload.DELETE(
    req('http://localhost:3000/api/rag/upload', { method: 'DELETE', body: { documentId } }),
  )
  const delBody = await readJson(del)
  assert.strictEqual(del.status, 200, JSON.stringify(delBody))
  assert.strictEqual((await docRows()).length, 0)
  assert.strictEqual((await chunkRows()).length, 0)

  // Deleting again is an honest 404, not a fake success.
  const again = await upload.DELETE(
    req('http://localhost:3000/api/rag/upload', { method: 'DELETE', body: { documentId } }),
  )
  assert.strictEqual(again.status, 404)
})

test('rag-honesty: query distinguishes no-documents from no-match', async () => {
  authA()
  // No documents at all.
  let res = await query.POST(req('http://localhost:3000/api/rag/query', { body: { query: 'refund?' } }))
  let body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.match(String(body.message), /no documents|upload/i)

  // A document exists but its chunk is orthogonal to the query vector.
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: new ObjectId(), userId: USER, name: 'Other.txt', preview: '', createdAt: new Date(),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: 'doc-x', text: 'Unrelated content.', chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(1),
  })
  res = await query.POST(req('http://localhost:3000/api/rag/query', { body: { query: 'refund?' } }))
  body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  assert.strictEqual(body.results.length, 0)
  assert.doesNotMatch(String(body.message), /no documents uploaded/i,
    `documents exist but message claims none: ${body.message}`)
})

test('rag-honesty: non-string query/question is a 400, not a 500', async () => {
  authA()
  const q = await query.POST(req('http://localhost:3000/api/rag/query', { body: { query: 123 } }))
  assert.strictEqual(q.status, 400, `query status ${q.status}`)
  const c = await chat.POST(req('http://localhost:3000/api/rag/chat', { body: { question: { x: 1 } } }))
  assert.strictEqual(c.status, 400, `chat status ${c.status}`)
})

test('rag-honesty: status sample chunks show decrypted text, never ciphertext', async () => {
  authA()
  const plain = 'The refund window is seven days.'
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: 'doc-1', text: encryptChunkText(plain), chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  const res = await status.GET(req('http://localhost:3000/api/rag/status', { method: 'GET' }))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))
  const sample = body.knowledge_base.sample_chunks[0]
  assert.ok(sample.text.includes('refund window'), `sample text is not plaintext: ${sample.text}`)
  assert.strictEqual(body.knowledge_base.chunks, 1)
})

test('rag-honesty: reindex with every chunk failing reports failed, not completed', async () => {
  const jobId = new ObjectId()
  await dbFake.__db.collection('rag_reindex_jobs').insertOne({
    _id: jobId, userId: USER, status: 'running', total: 1, reindexed: 0, failed: 0,
    error: null, createdAt: new Date(), updatedAt: new Date(), finishedAt: null,
  })
  // Empty text can never embed.
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: 'doc-1', text: encryptChunkText('   '), chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  await runReindexJob(String(jobId), USER)
  const job = await getReindexJob(USER, String(jobId))
  assert.strictEqual(job.failed, 1)
  assert.strictEqual(job.reindexed, 0)
  assert.strictEqual(job.status, 'failed', `all-failed job reported as ${job.status}`)
})

test('rag-honesty: one empty chunk does not poison its reindex page', async () => {
  const jobId = new ObjectId()
  await dbFake.__db.collection('rag_reindex_jobs').insertOne({
    _id: jobId, userId: USER, status: 'running', total: 2, reindexed: 0, failed: 0,
    error: null, createdAt: new Date(), updatedAt: new Date(), finishedAt: null,
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: 'doc-1', text: '', chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(1),
  })
  const goodId = new ObjectId()
  await dbFake.__db.collection('rag_chunks').insertOne({
    _id: goodId, userId: USER, documentId: 'doc-1',
    text: encryptChunkText('Good chunk text about refunds.'), chunkIndex: 1,
    embedding: embeddingsFake.__basisVector(1),
  })
  await runReindexJob(String(jobId), USER)
  const job = await getReindexJob(USER, String(jobId))
  assert.strictEqual(job.reindexed, 1, JSON.stringify(job))
  assert.strictEqual(job.failed, 1, JSON.stringify(job))
  assert.notStrictEqual(job.status, 'completed', 'partial failure must not read as clean completion')
})

test('rag-honesty: invalid reindex jobId returns no job, not the latest one', async () => {
  await dbFake.__db.collection('rag_reindex_jobs').insertOne({
    _id: new ObjectId(), userId: USER, status: 'completed', total: 3, reindexed: 3, failed: 0,
    error: null, createdAt: new Date(), updatedAt: new Date(), finishedAt: new Date(),
  })
  const job = await getReindexJob(USER, 'not-a-real-job-id')
  assert.strictEqual(job, null, 'invalid jobId must not silently return another job')
  // Another user's job is invisible too.
  const mine = await dbFake.__db.collection('rag_reindex_jobs').find({}).toArray()
  const foreign = await getReindexJob(OTHER, String(mine[0]._id))
  assert.strictEqual(foreign, null)
})

test('rag-honesty: knowledge API enforces the same 25-document Free cap', async () => {
  authA()
  // Seed the caller at the Free cap (25 document rows, as the uploader counts).
  for (let i = 0; i < 25; i++) {
    await dbFake.__db.collection('rag_documents').insertOne({
      _id: new ObjectId(), userId: USER, name: `seed-${i}.txt`, preview: '', createdAt: new Date(),
    })
  }
  const kbRes = await knowledge.POST(req('http://localhost:3000/api/knowledge', { body: { name: 'Cap KB' } }))
  const kbBody = await readJson(kbRes)
  assert.strictEqual(kbRes.status, 201, JSON.stringify(kbBody))
  const kbId = kbBody.knowledgeBase.id
  const res = await knowledge.POST(
    req(`http://localhost:3000/api/knowledge/${kbId}/documents`, {
      body: { name: 'One too many', text: 'This document is over the Free plan cap.' },
    }),
  )
  const body = await readJson(res)
  assert.strictEqual(res.status, 403, `expected cap refusal, got ${res.status} ${JSON.stringify(body)}`)
  assert.strictEqual((await docRows()).length, 25, 'over-cap document was stored')
})

test('rag-honesty: other user\'s document ids retrieve nothing', async () => {
  const { searchChunks } = require('@/lib/rag/vectorStore')
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: OTHER, documentId: 'foreign-doc', text: 'Foreign private chunk.', chunkIndex: 0,
    embedding: embeddingsFake.__basisVector(0),
  })
  const scoped = await searchChunks({
    userId: USER, queryVector: embeddingsFake.__basisVector(0), topK: 5, documentIds: ['foreign-doc'],
  })
  assert.strictEqual(scoped.hits.length, 0, 'foreign document id leaked into retrieval')
  const unscoped = await searchChunks({
    userId: USER, queryVector: embeddingsFake.__basisVector(0), topK: 5,
  })
  assert.strictEqual(unscoped.hits.length, 0, 'foreign chunk leaked into whole-library retrieval')
})
