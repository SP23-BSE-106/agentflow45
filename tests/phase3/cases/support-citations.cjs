/**
 * Support-workflow citation contract tests (Job 2, Lane B — S4/S5, D5).
 *
 * Fixed behaviour under test:
 * - enrichSources joins each hit's documentId to rag_documents (owner
 *   scoped) and resolves the stored name; unknown/missing documents and
 *   guest runs yield documentName null, never an invented name. Hit
 *   order is preserved and text is truncated to 300 chars, matching
 *   what runRagNode does today.
 * - citationInstructions tells the answer node to cite as
 *   `Source: <Document name>` only from retrieved documents, never to
 *   fabricate a citation, to report conflicting documents as
 *   inconsistent, and to give the §2 honest refusal when retrieval
 *   found nothing usable.
 * - honestRefusalText is the §2 refusal verbatim.
 * - deriveRetrievalOutcome covers grounded / no-relevant-chunks /
 *   no-documents / failed.
 * - citedNamesAreReal (proof P7 helper) catches an invented citation
 *   and passes a real one.
 *
 * Fixtures are built from parts at runtime; no key-shaped literals.
 */
'use strict'

const { test, assert } = require('../harness.cjs')
const { ObjectId } = require('mongodb')
const dbFake = require('../fakes/db.cjs')
const jwtFake = require('../fakes/jwt.cjs')

const { enrichSources } = require('@/lib/rag/sources')
const {
  citationInstructions,
  honestRefusalText,
  deriveRetrievalOutcome,
  citedNamesAreReal,
} = require('@/lib/workflow/citationPrompt')

const REFUSAL =
  "I'm sorry, but I couldn't find sufficient information about this in the available AgentFlow documentation. I don't want to provide you with incorrect information."

async function seedDoc(name) {
  const id = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: id,
    userId: jwtFake.USER_A_ID,
    name,
    source: { type: 'text', filename: name },
    preview: `${name} preview...`,
    createdAt: new Date(),
  })
  return id.toString()
}

function groundedOutcome(names) {
  return { status: 'grounded', documentNames: names }
}

test('citations: enrichSources resolves document names in hit order', async () => {
  const billingId = await seedDoc('Billing Policy')
  const refundId = await seedDoc('Refund Policy')
  const enriched = await enrichSources(
    [
      { text: 'Refunds take seven days.', similarity: 0.9, documentId: refundId },
      { text: 'Billing is monthly.', similarity: 0.8, documentId: billingId },
    ],
    jwtFake.USER_A_ID,
  )
  assert.strictEqual(enriched.length, 2)
  assert.strictEqual(enriched[0].documentName, 'Refund Policy')
  assert.strictEqual(enriched[0].documentId, refundId)
  assert.strictEqual(enriched[0].similarity, 0.9)
  assert.strictEqual(enriched[0].text, 'Refunds take seven days.')
  assert.strictEqual(enriched[1].documentName, 'Billing Policy')
})

test('citations: unknown documentId resolves to null, never invented', async () => {
  const missingId = new ObjectId().toString()
  const enriched = await enrichSources(
    [
      { text: 'Orphan chunk.', similarity: 0.9, documentId: missingId },
      { text: 'Legacy chunk.', similarity: 0.8, documentId: 'doc-1' },
      { text: 'No id chunk.', similarity: 0.7 },
    ],
    jwtFake.USER_A_ID,
  )
  assert.strictEqual(enriched[0].documentName, null)
  assert.strictEqual(enriched[0].documentId, missingId)
  assert.strictEqual(enriched[1].documentName, null)
  assert.strictEqual(enriched[2].documentName, null)
  assert.strictEqual(enriched[2].documentId, undefined)
})

test('citations: guest gets no DB lookup and null names', async () => {
  const billingId = await seedDoc('Billing Policy')
  const enriched = await enrichSources(
    [{ text: 'Billing is monthly.', similarity: 0.9, documentId: billingId }],
    'guest',
  )
  assert.strictEqual(enriched.length, 1)
  assert.strictEqual(enriched[0].documentName, null)
  assert.strictEqual(enriched[0].documentId, billingId)
})

test('citations: enrichSources preserves order and truncates text to 300 chars', async () => {
  const billingId = await seedDoc('Billing Policy')
  const longText = 'x'.repeat(500)
  const shortText = 'Short chunk.'
  const enriched = await enrichSources(
    [
      { text: longText, similarity: 0.9, documentId: billingId },
      { text: shortText, similarity: 0.8, documentId: billingId },
    ],
    jwtFake.USER_A_ID,
  )
  assert.strictEqual(enriched[0].text.length, 300, `long text not truncated: ${enriched[0].text.length}`)
  assert.strictEqual(enriched[0].text, 'x'.repeat(300))
  assert.strictEqual(enriched[1].text, shortText)
  assert.strictEqual(enriched[0].documentName, 'Billing Policy')
  assert.strictEqual(enriched[1].documentName, 'Billing Policy')
})

test('citations: enrichSources never leaks another user’s documents', async () => {
  const otherId = new ObjectId()
  await dbFake.__db.collection('rag_documents').insertOne({
    _id: otherId,
    userId: jwtFake.USER_B_ID,
    name: 'Other User Policy',
    source: { type: 'text', filename: 'Other User Policy' },
    preview: 'other...',
    createdAt: new Date(),
  })
  const enriched = await enrichSources(
    [{ text: 'Chunk.', similarity: 0.9, documentId: otherId.toString() }],
    jwtFake.USER_A_ID,
  )
  assert.strictEqual(enriched[0].documentName, null)
})

test('citations: citationInstructions grounds citations and forbids fabrication', async () => {
  const sources = [
    { text: 'Billing is monthly.', similarity: 0.9, documentId: 'd1', documentName: 'Billing Policy' },
    { text: 'Refunds take seven days.', similarity: 0.8, documentId: 'd2', documentName: 'Refund Policy' },
  ]
  const text = citationInstructions(sources, groundedOutcome(['Billing Policy', 'Refund Policy']))
  assert.ok(text.includes('Source: <Document name>'), 'missing Source format')
  assert.ok(text.includes('Billing Policy'), 'missing retrieved document name')
  assert.ok(/never.*invent/i.test(text), 'missing no-fabrication rule')
  assert.ok(/inconsistent/i.test(text), 'missing conflict rule')
  assert.ok(!text.includes('retrievalOutcome'), 'instruction leaks an internal field name')
  assert.ok(!text.includes('documentName'), 'instruction leaks an internal field name')
})

test('citations: citationInstructions instructs the refusal for both no-chunks outcomes', async () => {
  const emptySources = []
  const noChunks = citationInstructions(emptySources, { status: 'no-relevant-chunks', documentNames: [] })
  assert.ok(noChunks.includes(REFUSAL), 'no-relevant-chunks text lacks the §2 refusal')
  assert.ok(/general knowledge/i.test(noChunks), 'no-relevant-chunks text lacks the general-knowledge ban')
  const noDocs = citationInstructions(emptySources, { status: 'no-documents', documentNames: [] })
  assert.ok(noDocs.includes(REFUSAL), 'no-documents text lacks the §2 refusal')
  const failed = citationInstructions(emptySources, { status: 'failed', documentNames: [] })
  assert.ok(failed.includes(REFUSAL), 'failed text lacks the §2 refusal')
})

test('citations: honestRefusalText matches the §2 wording verbatim', async () => {
  assert.strictEqual(honestRefusalText('AI Customer Support Agent'), REFUSAL)
  assert.strictEqual(honestRefusalText(''), REFUSAL)
})

test('citations: deriveRetrievalOutcome covers all four statuses', async () => {
  const grounded = deriveRetrievalOutcome(
    [{ documentName: 'Billing Policy' }, { documentName: 'Billing Policy' }, { documentName: null }],
    2,
  )
  assert.strictEqual(grounded.status, 'grounded')
  assert.deepStrictEqual(grounded.documentNames, ['Billing Policy'])

  assert.strictEqual(deriveRetrievalOutcome([], 3).status, 'no-relevant-chunks')
  assert.strictEqual(deriveRetrievalOutcome([], true).status, 'no-relevant-chunks')
  assert.strictEqual(deriveRetrievalOutcome([], 0).status, 'no-documents')
  assert.strictEqual(deriveRetrievalOutcome([], false).status, 'no-documents')
  assert.strictEqual(deriveRetrievalOutcome([], 0, new Error('boom')).status, 'failed')
  assert.strictEqual(deriveRetrievalOutcome([{ documentName: 'Billing Policy' }], 1, new Error('boom')).status, 'failed')
})

test('citations: citedNamesAreReal passes real citations and catches invented ones', async () => {
  const sources = [
    { text: 'Billing is monthly.', similarity: 0.9, documentId: 'd1', documentName: 'Billing Policy' },
    { text: 'Refunds take seven days.', similarity: 0.8, documentId: 'd2', documentName: 'Refund Policy' },
  ]
  const real = citedNamesAreReal(
    'Billing is monthly.\n\nSource: Billing Policy\n\nRefunds take seven days.\n\nSource: Refund Policy',
    sources,
  )
  assert.strictEqual(real.ok, true, JSON.stringify(real))
  assert.deepStrictEqual(real.cited, ['Billing Policy', 'Refund Policy'])
  assert.deepStrictEqual(real.invented, [])

  const invented = citedNamesAreReal(
    'Refunds take thirty days.\n\nSource: Secret Refund Rules',
    sources,
  )
  assert.strictEqual(invented.ok, false, JSON.stringify(invented))
  assert.deepStrictEqual(invented.cited, ['Secret Refund Rules'])
  assert.deepStrictEqual(invented.invented, ['Secret Refund Rules'])

  const mixed = citedNamesAreReal('Billing is monthly.\n\nSource: Billing Policy\n\nSource: Made Up Doc', sources)
  assert.strictEqual(mixed.ok, false)
  assert.deepStrictEqual(mixed.invented, ['Made Up Doc'])

  const none = citedNamesAreReal('No citations here.', sources)
  assert.strictEqual(none.ok, true)
  assert.deepStrictEqual(none.cited, [])
})
