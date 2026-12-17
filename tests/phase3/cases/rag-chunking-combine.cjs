/**
 * Chunking/ingest combine-audit regression tests (Lane A).
 *
 * Pins the bugs found auditing chunker.ts, the upload handler, the
 * knowledge store ingest, embeddings.ts, chunkCrypto.ts and
 * reindexJobs.ts:
 *  - overlap=0 was read with `||` and silently became 50 (massive
 *    duplication, mid-word chunk starts); chunkSize=0/NaN became 500,
 *    a negative chunkSize looped forever, negative overlap skipped
 *    content, and overlap >= chunkSize dropped the document tail;
 *  - boundary choice took the LAST '.', '\n' or ' ' in the window, so
 *    chunks ended mid-sentence/mid-table-row/with a bare list marker
 *    even when a sentence/paragraph/row boundary was available, a
 *    boundary just before the window midpoint was invisible (avoidable
 *    mid-word cuts), '!'/'?' were not sentence ends, tabs were not word
 *    boundaries, and a boundary at the window end made chunkSize+1
 *    chunks;
 *  - generateEmbeddings(texts, NaN) resolved with an array of holes,
 *    cosineSimilarity returned NaN for non-finite vectors;
 *  - tokenize was ASCII-only: Urdu chunks hashed to [] and accented
 *    words were shredded, so the keyword leg could never match them;
 *  - upload/store/reindex trusted the vector count: a short vector
 *    list stored fewer chunks than reported (or wrote
 *    `embedding: undefined` and counted it reindexed);
 *  - reindex never recomputed tokenHashes (legacy rows stayed
 *    keyword-invisible), counted writes that matched nothing, and
 *    could report reindexed+failed past the job total;
 *  - the 500-chunk cap must refuse honestly (nothing stored, never a
 *    silent truncation), and chunk metadata (documentId/owner/
 *    position) must be exact and survive reindex unchanged.
 *
 * Runs on the phase-3 fakes — no live calls, no real user data. The
 * real embeddings module is required by relative path (the hook fakes
 * '@/lib/rag/embeddings') only for its validation/cosine behaviour,
 * which never loads the model.
 */
'use strict'

const path = require('node:path')
const { test, readJson, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')
const embeddingsFake = require('../fakes/embeddings.cjs')

const { chunkText } = require('@/lib/rag/chunker')
const chunkCrypto = require('@/lib/rag/chunkCrypto')
const { encryptChunkText, decryptChunkText, hashChunkTokens, tokenize, keywordScoreHashes } =
  chunkCrypto
const upload = require('@/app/api/rag/upload/handler')
const store = require('@/lib/knowledge/store')
const { runReindexJob, getReindexJob } = require('@/lib/rag/reindexJobs')
const realEmbeddings = require(path.join(__dirname, '..', 'out', 'src', 'lib', 'rag', 'embeddings.js'))

// Same insertMany shim as rag-honesty.cjs (fake DB has none).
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

function uploadReq(fileName, content) {
  const form = new FormData()
  form.append('file', new File([content], fileName, { type: 'text/plain' }))
  form.append('name', fileName)
  return new Request('http://localhost:3000/api/rag/upload', { method: 'POST', body: form })
}

async function docRows() {
  return dbFake.__db.collection('rag_documents').find({}).toArray()
}
async function chunkRows() {
  return dbFake.__db.collection('rag_chunks').find({}).toArray()
}

// ── chunker: options ─────────────────────────────────────────────────

test('chunking: overlap=0 is honoured — exact coverage, no duplication', () => {
  const text = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ')
  const chunks = chunkText(text, { chunkSize: 60, overlap: 0 })
  assert.strictEqual(chunks.join(' '), text, 'overlap=0 chunks must reassemble the document')
  for (const chunk of chunks) assert.ok(chunk.length <= 60, `chunk over chunkSize: ${chunk.length}`)
})

test('chunking: invalid options throw instead of hanging or mangling', () => {
  const text = 'alpha beta gamma delta '.repeat(30)
  for (const options of [
    { chunkSize: 0 },
    { chunkSize: -10, overlap: 0 },
    { chunkSize: NaN },
    { chunkSize: Infinity },
    { chunkSize: 10.5 },
    { chunkSize: 100, overlap: -1 },
    { chunkSize: 100, overlap: 100 },
    { chunkSize: 100, overlap: 150 },
    { chunkSize: 100, overlap: NaN },
    { chunkSize: 100, overlap: 2.5 },
  ]) {
    assert.throws(() => chunkText(text, options), RangeError, JSON.stringify(options))
  }
  // A small explicit chunkSize with the default overlap stays usable,
  // and the tail is kept (the old exit dropped it here).
  const tabbed =
    'one\ttwo\tthree\tfour\tfive\tsix\tseven\teight\tnine\tten\televen\ttwelve\tthirteen\tfourteen\tfifteen'
  const chunks = chunkText(tabbed, { chunkSize: 40 })
  assert.ok(chunks[chunks.length - 1].includes('fifteen'), 'tail dropped for small chunkSize')
  const words = new Set(tabbed.split('\t'))
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 40)
    for (const word of chunk.split('\t')) {
      assert.ok(words.has(word), `mid-word fragment in chunk: ${JSON.stringify(word)}`)
    }
  }
})

test('chunking: sentence, paragraph, ? and ! boundaries beat later spaces', () => {
  const sentence =
    'First sentence is complete here. ' +
    'second sentence keeps going with many ordinary words and more words here and there today. '.repeat(3)
  assert.strictEqual(
    chunkText(sentence, { chunkSize: 80, overlap: 0 })[0],
    'First sentence is complete here.',
  )
  const para =
    'Para one has enough words to matter here.\n\n' +
    'Para two starts and continues with ordinary words for a while longer here. '.repeat(2)
  assert.strictEqual(
    chunkText(para, { chunkSize: 80, overlap: 0 })[0],
    'Para one has enough words to matter here.',
  )
  const marks =
    'Is this ready yet? Yes it is ready now! ' +
    'more ordinary words follow after that point in the document body text here. '.repeat(2)
  assert.strictEqual(
    chunkText(marks, { chunkSize: 70, overlap: 0 })[0],
    'Is this ready yet? Yes it is ready now!',
  )
  // Decimals and abbreviations are not sentence ends.
  const decimal =
    'The price is 3.14159 dollars and the value e.g. this example continues with more words to fill the chunk body out fully here today.'
  const first = chunkText(decimal, { chunkSize: 60, overlap: 0 })[0]
  assert.ok(!first.endsWith('3.') && !first.endsWith('e.g.'), `split at decimal/abbreviation: ${first}`)
})

test('chunking: headings, table rows and list items are not shredded', () => {
  const heading =
    'Intro paragraph with several words in it to fill space.\n\n# Important Heading\n' +
    'Body under heading explains the thing in detail with enough words. '.repeat(3)
  const headingChunks = chunkText(heading, { chunkSize: 90, overlap: 0 })
  assert.ok(
    headingChunks.some((c) => c.startsWith('# Important Heading\nBody under heading')),
    `heading orphaned from its body: ${JSON.stringify(headingChunks)}`,
  )
  assert.ok(
    !headingChunks.some((c) => c.trimEnd().endsWith('# Important Heading')),
    'a chunk ends on the heading line alone',
  )

  const table =
    '| Name | Value |\n|---|---|\n| alpha | one two three four five |\n' +
    '| beta | six seven eight nine ten |\n| gamma | eleven twelve thirteen |\n'
  for (const chunk of chunkText(table.repeat(2), { chunkSize: 80, overlap: 0 })) {
    for (const line of chunk.split('\n')) {
      assert.ok(line.trim().endsWith('|'), `table row shredded: ${JSON.stringify(line)}`)
    }
  }

  const list =
    '- first item with several words in it\n- second item also has several words\n' +
    '- third item has even more words here\n- fourth item wraps this list up now\n'
  for (const chunk of chunkText(list.repeat(2), { chunkSize: 80, overlap: 0 })) {
    assert.ok(!/(^|\n)-$/.test(chunk.trimEnd()), `bare list marker: ${JSON.stringify(chunk)}`)
    for (const line of chunk.split('\n')) {
      assert.ok(line.startsWith('- '), `list item shredded: ${JSON.stringify(line)}`)
    }
  }
})

test('chunking: no avoidable mid-word cut, never over chunkSize, tail kept', () => {
  // A space just before the window midpoint is a usable boundary.
  const avoidable = `${'x'.repeat(39)} ${'y'.repeat(55)} ${'z'.repeat(80)}`
  const chunks = chunkText(avoidable, { chunkSize: 80, overlap: 0 })
  assert.strictEqual(chunks[0], 'x'.repeat(39))
  assert.strictEqual(chunks[1], 'y'.repeat(55))

  // A boundary exactly at the window end must not make chunkSize+1.
  const atEnd = `${'a'.repeat(50)}.${'b '.repeat(60)}`
  for (const chunk of chunkText(atEnd, { chunkSize: 50, overlap: 0 })) {
    assert.ok(chunk.length <= 50, `chunk of ${chunk.length} over chunkSize 50`)
  }

  // Boundary-less text and whitespace runs: no empty chunks, tail kept.
  const solid = `${'x'.repeat(4321)}TAILMARKER`
  const solidChunks = chunkText(solid, { chunkSize: 500, overlap: 50 })
  assert.ok(solidChunks[solidChunks.length - 1].includes('TAILMARKER'))
  const gappy = chunkText(`hello world. ${' '.repeat(300)}tail end here.`, {
    chunkSize: 100,
    overlap: 10,
  })
  assert.deepStrictEqual(gappy, ['hello world.', 'tail end here.'])
  assert.deepStrictEqual(chunkText('   \n\n  ', { chunkSize: 100, overlap: 10 }), [])
})

test('chunking: overlap restarts at a word start and never exceeds the request', () => {
  const text = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ')
  const chunks = chunkText(text, { chunkSize: 60, overlap: 17 })
  assert.ok(chunks.length > 2)
  for (let i = 1; i < chunks.length; i++) {
    const firstWord = chunks[i].split(' ')[0]
    assert.match(firstWord, /^word\d+$/, `chunk ${i} starts mid-word: ${chunks[i]}`)
    // The repeated tail is a suffix of the previous chunk, <= overlap.
    const prevWords = chunks[i - 1].split(' ')
    const repeated = chunks[i].split(' ').filter((w) => prevWords.includes(w))
    assert.ok(repeated.join(' ').length <= 17, `overlap exceeded: ${repeated.join(' ')}`)
  }
})

// ── embeddings / chunkCrypto units ───────────────────────────────────

test('embeddings: invalid concurrency and empty texts reject, cosine is finite', async () => {
  await assert.rejects(() => realEmbeddings.generateEmbeddings(['hello'], NaN), RangeError)
  await assert.rejects(() => realEmbeddings.generateEmbeddings(['hello'], 0), RangeError)
  await assert.rejects(() => realEmbeddings.generateEmbeddings(['ok', '  '], 2), /empty text \(index 1\)/)
  assert.deepStrictEqual(await realEmbeddings.generateEmbeddings([], 4), [])
  assert.strictEqual(realEmbeddings.cosineSimilarity([NaN, 1], [1, 1]), 0)
  assert.strictEqual(realEmbeddings.cosineSimilarity([Infinity, 1], [1, 1]), 0)
  assert.strictEqual(realEmbeddings.cosineSimilarity([1, 0], [1, 0]), 1)
})

test('chunkCrypto: round-trip and unicode tokenisation for keyword hashes', () => {
  for (const text of ['سلام دنیا — refund policy', 'Café naïve résumé: colons: here', 'x'.repeat(600)]) {
    const cipher = encryptChunkText(text)
    assert.notStrictEqual(cipher, text)
    assert.strictEqual(decryptChunkText(cipher), text)
  }
  assert.deepStrictEqual(tokenize('سلام دنیا refund café'), ['سلام', 'دنیا', 'refund', 'café'])
  const chunk = 'سلام دنیا refund window'
  assert.ok(hashChunkTokens(chunk).length >= 4, 'unicode chunk must produce token hashes')
  assert.strictEqual(keywordScoreHashes(tokenize('سلام refund'), hashChunkTokens(chunk)), 1)
})

// ── ingest: metadata, 1:1 embeddings, cap ────────────────────────────

test('ingest: upload stores exact metadata, 1:1 embeddings, decryptable chunks', async () => {
  jwtFake.__setToken('tok-user-a')
  const text = 'The refund window is seven days for every order placed online. '.repeat(30)
  const res = await upload.POST(uploadReq('policy.txt', text))
  const body = await readJson(res)
  assert.strictEqual(res.status, 200, JSON.stringify(body))

  const expected = chunkText(text, { chunkSize: 500, overlap: 50 })
  assert.strictEqual(body.totalChunks, expected.length)
  const rows = (await chunkRows()).sort((a, b) => a.chunkIndex - b.chunkIndex)
  assert.strictEqual(rows.length, expected.length, 'stored chunks must match reported total')
  rows.forEach((row, index) => {
    assert.strictEqual(row.documentId, body.documentId)
    assert.strictEqual(row.userId, USER)
    assert.strictEqual(row.chunkIndex, index)
    assert.strictEqual(row.chunkCount, expected.length)
    assert.strictEqual(decryptChunkText(row.text), expected[index])
    assert.strictEqual(row.embedding.length, 384)
    assert.deepStrictEqual(row.tokenHashes, hashChunkTokens(expected[index]))
  })
  assert.strictEqual((await docRows()).length, 1)
})

test('ingest: a short vector list stores nothing (upload and KB store)', async () => {
  jwtFake.__setToken('tok-user-a')
  const original = embeddingsFake.generateEmbeddings
  embeddingsFake.generateEmbeddings = async () => [embeddingsFake.__basisVector(0)]
  try {
    const text = 'The refund window is seven days for every order placed online. '.repeat(30)
    const res = await upload.POST(uploadReq('short.txt', text))
    assert.notStrictEqual(res.status, 200, 'short vector list must not succeed')
    assert.strictEqual((await docRows()).length, 0)
    assert.strictEqual((await chunkRows()).length, 0)

    const kb = await store.createKnowledgeBase(USER, { name: 'Short vectors KB' })
    await assert.rejects(
      () => store.addDocument(USER, kb._id.toString(), { name: 'Doc', text }),
      /Embedding failed/,
    )
    assert.strictEqual((await docRows()).length, 0, 'KB ingest stored a document on short vectors')
    assert.strictEqual((await chunkRows()).length, 0, 'KB ingest stored partial chunks')
  } finally {
    embeddingsFake.generateEmbeddings = original
  }
})

test('ingest: 500-chunk cap refuses honestly and stores nothing', async () => {
  jwtFake.__setToken('tok-user-a')
  const long = 'word '.repeat(60_000)
  assert.ok(chunkText(long, { chunkSize: 500, overlap: 50 }).length > 500)
  const res = await upload.POST(uploadReq('long.txt', long))
  const body = await readJson(res)
  assert.strictEqual(res.status, 413, JSON.stringify(body))
  assert.match(String(body.error), /500/)
  assert.match(String(body.error), /nothing was stored/i)
  assert.strictEqual((await docRows()).length, 0)
  assert.strictEqual((await chunkRows()).length, 0)

  const kb = await store.createKnowledgeBase(USER, { name: 'Cap KB' })
  await assert.rejects(
    () => store.addDocument(USER, kb._id.toString(), { name: 'Long', text: long }),
    (err) => err.status === 413 && /nothing was stored/i.test(err.message),
  )
  assert.strictEqual((await docRows()).length, 0)
  assert.strictEqual((await chunkRows()).length, 0)
})

test('ingest: KB store chunks carry owner/position metadata', async () => {
  const kb = await store.createKnowledgeBase(USER, { name: 'Metadata KB' })
  const text = 'Shipping takes three days for every parcel we send out. '.repeat(30)
  const { document, chunks } = await store.addDocument(USER, kb._id.toString(), {
    name: 'Shipping',
    text,
  })
  const expected = chunkText(text, { chunkSize: 500, overlap: 50 })
  assert.strictEqual(chunks, expected.length)
  const rows = (await chunkRows()).sort((a, b) => a.chunkIndex - b.chunkIndex)
  assert.strictEqual(rows.length, expected.length)
  rows.forEach((row, index) => {
    assert.strictEqual(row.documentId, document._id.toString())
    assert.strictEqual(row.userId, USER)
    assert.strictEqual(row.knowledgeBaseId, kb._id.toString())
    assert.strictEqual(row.chunkIndex, index)
    assert.strictEqual(row.chunkCount, expected.length)
    assert.strictEqual(decryptChunkText(row.text), expected[index])
    assert.strictEqual(row.embedding.length, 384)
  })
})

// ── reindex ──────────────────────────────────────────────────────────

async function seedJob(total) {
  const jobId = new ObjectId()
  await dbFake.__db.collection('rag_reindex_jobs').insertOne({
    _id: jobId, userId: USER, status: 'running', total, reindexed: 0, failed: 0,
    error: null, createdAt: new Date(), updatedAt: new Date(), finishedAt: null,
  })
  return jobId
}

test('reindex: identity and text unchanged, tokenHashes backfilled', async () => {
  const plain = 'Legacy plaintext chunk about refunds.'
  const cipher = encryptChunkText('Encrypted chunk about shipping.')
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: 'doc-legacy', chunkIndex: 0, chunkCount: 2,
    text: plain, embedding: embeddingsFake.__basisVector(1),
  })
  await dbFake.__db.collection('rag_chunks').insertOne({
    userId: USER, documentId: 'doc-enc', chunkIndex: 1, chunkCount: 2,
    text: cipher, tokenHashes: hashChunkTokens('Encrypted chunk about shipping.'),
    embedding: embeddingsFake.__basisVector(1),
  })
  const jobId = await seedJob(2)
  await runReindexJob(String(jobId), USER)
  const job = await getReindexJob(USER, String(jobId))
  assert.strictEqual(job.status, 'completed', JSON.stringify(job))
  assert.strictEqual(job.reindexed, 2)
  assert.strictEqual(job.failed, 0)

  const rows = (await chunkRows()).sort((a, b) => a.chunkIndex - b.chunkIndex)
  assert.strictEqual(rows[0].text, plain, 'reindex must not rewrite plaintext')
  assert.strictEqual(rows[1].text, cipher, 'reindex must not re-encrypt ciphertext')
  assert.strictEqual(rows[0].documentId, 'doc-legacy')
  assert.strictEqual(rows[1].documentId, 'doc-enc')
  assert.strictEqual(rows[0].chunkCount, 2)
  assert.deepStrictEqual(rows[0].embedding, embeddingsFake.__basisVector(0))
  assert.deepStrictEqual(rows[0].tokenHashes, hashChunkTokens(plain), 'legacy tokenHashes backfilled')
  assert.deepStrictEqual(
    rows[1].tokenHashes,
    hashChunkTokens('Encrypted chunk about shipping.'),
    'current tokenHashes identical after reindex',
  )
})

test('reindex: short vector batch fails whole, old embeddings kept', async () => {
  for (let i = 0; i < 2; i++) {
    await dbFake.__db.collection('rag_chunks').insertOne({
      userId: USER, documentId: 'doc-1', chunkIndex: i,
      text: encryptChunkText(`Chunk number ${i} about refunds.`),
      embedding: embeddingsFake.__basisVector(1),
    })
  }
  const jobId = await seedJob(2)
  const original = embeddingsFake.generateEmbeddings
  embeddingsFake.generateEmbeddings = async () => [embeddingsFake.__basisVector(0)]
  try {
    await runReindexJob(String(jobId), USER)
  } finally {
    embeddingsFake.generateEmbeddings = original
  }
  const job = await getReindexJob(USER, String(jobId))
  assert.strictEqual(job.reindexed, 0, JSON.stringify(job))
  assert.strictEqual(job.failed, 2, JSON.stringify(job))
  assert.strictEqual(job.status, 'failed')
  for (const row of await chunkRows()) {
    assert.deepStrictEqual(row.embedding, embeddingsFake.__basisVector(1), 'old embedding overwritten')
  }
})

test('reindex: counts never exceed the job total snapshot', async () => {
  for (let i = 0; i < 2; i++) {
    await dbFake.__db.collection('rag_chunks').insertOne({
      userId: USER, documentId: 'doc-1', chunkIndex: i,
      text: `Plain chunk ${i} about refunds.`,
      embedding: embeddingsFake.__basisVector(1),
    })
  }
  // Total was 1 when the job started; the second chunk arrived after.
  const jobId = await seedJob(1)
  await runReindexJob(String(jobId), USER)
  const job = await getReindexJob(USER, String(jobId))
  assert.strictEqual(job.reindexed + job.failed, 1, JSON.stringify(job))
  const rows = (await chunkRows()).sort((a, b) => a.chunkIndex - b.chunkIndex)
  assert.deepStrictEqual(rows[0].embedding, embeddingsFake.__basisVector(0))
  assert.deepStrictEqual(rows[1].embedding, embeddingsFake.__basisVector(1), 'post-snapshot chunk reindexed')
})
