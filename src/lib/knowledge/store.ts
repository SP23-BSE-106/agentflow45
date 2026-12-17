/**
 * Knowledge-base store (AF-016).
 *
 * Multi-KB management + document versioning on top of the existing
 * `rag_documents` / `rag_chunks` collections (see types.ts for the shape).
 * Every function takes `userId` first and scopes every query by it, so a
 * caller can never read, edit or delete another user's KB, document or
 * chunk — the same ownership rule the RAG uploader already enforces.
 *
 * Ingest order mirrors the uploader: chunk first, embed second, store
 * chunks third, insert the document row last — so a failure mid-ingest
 * leaves orphan chunks (invisible, unlisted) rather than a listed
 * document with zero chunks. Chunks are inserted one by one (insertOne):
 * the phase-3 fake DB has no insertMany, and the loop works identically
 * against real MongoDB.
 */

import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import { chunkText } from '@/lib/rag/chunker'
import { purgeDocumentsFromAgents } from '@/lib/rag/purgeDocuments'
import { generateEmbeddings, EMBEDDING_MODEL, EMBEDDING_DIMENSION } from '@/lib/rag/embeddings'
import { fetchUrlText } from './fetch'
import {
  KNOWLEDGE_BASES_COLLECTION,
  KB_DOCUMENTS_COLLECTION,
  KB_CHUNKS_COLLECTION,
  MAX_KB_NAME_CHARS,
  MAX_KB_DOCUMENT_BYTES,
  MAX_KB_DOCUMENT_CHUNKS,
  type KnowledgeBase,
  type KbDocumentVersion,
  type KbVersionSelector,
} from './types'
import { toObjectId } from '@/lib/mongo/objectId'
import { encryptChunkText, decryptChunkText, hashChunkTokens } from '@/lib/rag/chunkCrypto'
import { releaseCapSlot } from '@/lib/billing/capClaims'

export { KNOWLEDGE_BASES_COLLECTION, KB_DOCUMENTS_COLLECTION, KB_CHUNKS_COLLECTION }

/** An error that already knows its HTTP status (handlers pass it through). */
export class KbError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function cleanName(name: unknown, field = 'name'): string {
  if (typeof name !== 'string' || !name.trim()) {
    throw new KbError(400, `A ${field} is required.`)
  }
  const trimmed = name.trim()
  if (trimmed.length > MAX_KB_NAME_CHARS) {
    throw new KbError(400, `The ${field} is too long (maximum ${MAX_KB_NAME_CHARS} characters).`)
  }
  return trimmed
}

function asKb(row: Record<string, unknown>): KnowledgeBase {
  return {
    _id: row._id,
    userId: String(row.userId ?? ''),
    name: String(row.name ?? ''),
    ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(String(row.createdAt ?? '')),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : new Date(String(row.updatedAt ?? '')),
  }
}

function asDocVersion(row: Record<string, unknown>): KbDocumentVersion {
  const source = (row.source ?? {}) as Record<string, unknown>
  return {
    _id: row._id,
    userId: String(row.userId ?? ''),
    knowledgeBaseId: String(row.knowledgeBaseId ?? ''),
    documentKey: String(row.documentKey ?? row._id ?? ''),
    version: typeof row.version === 'number' ? row.version : 1,
    name: String(row.name ?? ''),
    source: {
      type: source.type === 'url' ? 'url' : 'text',
      ...(typeof source.filename === 'string' ? { filename: source.filename } : {}),
      ...(typeof source.url === 'string' ? { url: source.url } : {}),
    },
    preview: decryptChunkText(typeof row.preview === 'string' ? row.preview : ''),
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(String(row.createdAt ?? '')),
  }
}

// ── Knowledge bases ──────────────────────────────────────────────────────

export async function createKnowledgeBase(
  userId: string,
  input: { name: unknown; description?: unknown },
): Promise<KnowledgeBase> {
  const name = cleanName(input.name, 'knowledge base name')
  const description =
    typeof input.description === 'string' && input.description.trim()
      ? input.description.trim().slice(0, 500)
      : undefined
  const db = await getDb()
  const existing = await db
    .collection(KNOWLEDGE_BASES_COLLECTION)
    .findOne({ userId, name })
  if (existing) {
    throw new KbError(409, `A knowledge base named "${name}" already exists.`)
  }
  const now = new Date()
  const row = { userId, name, ...(description ? { description } : {}), createdAt: now, updatedAt: now }
  const { insertedId } = await db.collection(KNOWLEDGE_BASES_COLLECTION).insertOne(row as never)
  return asKb({ ...row, _id: insertedId })
}

export async function listKnowledgeBases(userId: string): Promise<KnowledgeBase[]> {
  const db = await getDb()
  const rows = (await db
    .collection(KNOWLEDGE_BASES_COLLECTION)
    .find({ userId })
    .sort({ createdAt: -1 })
    .toArray()) as unknown as Array<Record<string, unknown>>
  return rows.map(asKb)
}

export async function getKnowledgeBase(userId: string, kbId: string): Promise<KnowledgeBase | null> {
  const oid = toObjectId(kbId)
  if (!oid) return null
  const db = await getDb()
  const row = (await db
    .collection(KNOWLEDGE_BASES_COLLECTION)
    .findOne({ _id: oid, userId })) as unknown as Record<string, unknown> | null
  return row ? asKb(row) : null
}

export async function renameKnowledgeBase(
  userId: string,
  kbId: string,
  input: { name?: unknown; description?: unknown },
): Promise<KnowledgeBase | null> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) return null
  const updates: Record<string, unknown> = {}
  if (input.name !== undefined) {
    const name = cleanName(input.name, 'knowledge base name')
    const db = await getDb()
    const clash = (await db
      .collection(KNOWLEDGE_BASES_COLLECTION)
      .findOne({ userId, name })) as unknown as Record<string, unknown> | null
    if (clash && String(clash._id) !== String(kb._id)) {
      throw new KbError(409, `A knowledge base named "${name}" already exists.`)
    }
    updates.name = name
  }
  if (input.description !== undefined) {
    // Lane D: wrong type used to silently CLEAR the description and a
    // long one was silently truncated. null/'' clears on purpose.
    if (input.description !== null && typeof input.description !== 'string') {
      throw new KbError(400, 'description must be text.')
    }
    if (typeof input.description === 'string' && input.description.trim().length > 500) {
      throw new KbError(400, 'description must be at most 500 characters.')
    }
    updates.description =
      typeof input.description === 'string' ? input.description.trim() : ''
  }
  if (Object.keys(updates).length === 0) {
    throw new KbError(400, 'Nothing to update — send a name or description.')
  }
  const db = await getDb()
  await db
    .collection(KNOWLEDGE_BASES_COLLECTION)
    .updateOne(
      { _id: new ObjectId(String(kb._id)), userId },
      { $set: { ...updates, updatedAt: new Date() } },
    )
  const updated = await getKnowledgeBase(userId, kbId)
  return updated ?? kb
}

/**
 * Delete a KB and everything in it — its document versions and their
 * chunks. Every delete is scoped by userId AND knowledgeBaseId, so
 * another KB's documents can never be caught in the cascade.
 */
export async function deleteKnowledgeBase(
  userId: string,
  kbId: string,
): Promise<{ deleted: boolean; deletedDocuments: number; deletedChunks: number } | null> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) return null
  const db = await getDb()
  const doomed = await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .find({ userId, knowledgeBaseId: kbId }, { projection: { _id: 1, documentKey: 1 } })
    .toArray()
  const chunkResult = await db
    .collection(KB_CHUNKS_COLLECTION)
    .deleteMany({ userId, knowledgeBaseId: kbId })
  const docResult = await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .deleteMany({ userId, knowledgeBaseId: kbId })
  await purgeDocumentsFromAgents(db, userId, doomed.map((d) => String(d._id)))
  // Free the plan slots these distinct documents held (Lane B).
  const distinctDocs = new Set(
    (doomed as Array<{ _id?: unknown; documentKey?: unknown }>).map((d) =>
      typeof d.documentKey === 'string' && d.documentKey ? d.documentKey : String(d._id),
    ),
  )
  for (let i = 0; i < distinctDocs.size; i++) {
    await releaseCapSlot(db, { userId, kind: 'kb_document' })
  }
  await db
    .collection(KNOWLEDGE_BASES_COLLECTION)
    .deleteOne({ _id: new ObjectId(String(kb._id)), userId })
  return { deleted: true, deletedDocuments: docResult.deletedCount ?? 0, deletedChunks: chunkResult.deletedCount ?? 0 }
}

// ── Documents + versions ─────────────────────────────────────────────────

function assertDocumentText(text: unknown): string {
  if (typeof text !== 'string' || !text.trim()) {
    throw new KbError(400, 'Document text is required.')
  }
  if (Buffer.byteLength(text, 'utf-8') > MAX_KB_DOCUMENT_BYTES) {
    throw new KbError(413, `Document text is too large (maximum ${MAX_KB_DOCUMENT_BYTES / (1024 * 1024)} MB).`)
  }
  return text
}

/** Chunk + embed + store one version's chunks, then return the chunk count. */
async function ingestVersionChunks(
  userId: string,
  kbId: string,
  documentKey: string,
  documentId: string,
  version: number,
  text: string,
): Promise<number> {
  const textChunks = chunkText(text, { chunkSize: 500, overlap: 50 })
  if (textChunks.length === 0) {
    throw new KbError(400, 'No text chunks generated from document.')
  }
  if (textChunks.length > MAX_KB_DOCUMENT_CHUNKS) {
    // Honest cap: refused whole, never silently truncated to 500 chunks.
    throw new KbError(
      413,
      `Document produces ${textChunks.length} chunks, over the maximum of ${MAX_KB_DOCUMENT_CHUNKS}, so nothing was stored. Split it into smaller documents.`,
    )
  }
  // generateEmbeddings throws instead of falling back to a fake vector, so
  // a failure here aborts the ingest before anything is stored.
  const vectors = await generateEmbeddings(textChunks, 4)
  // Validate every vector BEFORE inserting any chunk, so a bad
  // embedding cannot leave a partial set behind (merge round). The count
  // must match 1:1 too: a short vector list used to store fewer chunks
  // than the reported count, silently losing the document tail.
  if (!Array.isArray(vectors) || vectors.length !== textChunks.length) {
    throw new KbError(500, 'Embedding failed. Try again.')
  }
  for (const vector of vectors) {
    if (
      !Array.isArray(vector) ||
      vector.length !== EMBEDDING_DIMENSION ||
      !vector.every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      throw new KbError(500, 'Embedding failed. Try again.')
    }
  }
  // Precompute every record (encryption + token hashes included) before
  // the first insert, so an encryption failure also leaves nothing behind.
  const records = vectors.map((vector, index) => ({
    documentId,
    userId,
    knowledgeBaseId: kbId,
    documentKey,
    version,
    chunkIndex: index,
    chunkCount: textChunks.length,
    text: encryptChunkText(textChunks[index]),
    tokenHashes: hashChunkTokens(textChunks[index]),
    embedding: vector,
    embeddingModel: EMBEDDING_MODEL,
    createdAt: new Date(),
  }))
  const db = await getDb()
  const chunksColl = db.collection(KB_CHUNKS_COLLECTION)
  try {
    for (const record of records) {
      await chunksColl.insertOne(record as never)
    }
  } catch (err) {
    // Roll back the partial insert: orphan chunks with no document
    // row would still be searchable (merge round).
    await chunksColl.deleteMany({ documentId, userId }).catch(() => {})
    throw err
  }
  return textChunks.length
}

export async function addDocument(
  userId: string,
  kbId: string,
  input: { name: unknown; text: unknown; source?: { type?: string; filename?: string; url?: string } },
): Promise<{ document: KbDocumentVersion; chunks: number }> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) throw new KbError(404, 'Knowledge base not found.')
  const name = cleanName(input.name, 'document name')
  const text = assertDocumentText(input.text)
  const documentKey = new ObjectId().toHexString()
  const documentObjectId = new ObjectId()
  const documentId = documentObjectId.toString()
  const chunks = await ingestVersionChunks(userId, kbId, documentKey, documentId, 1, text)
  const now = new Date()
  const row = {
    _id: documentObjectId,
    userId,
    knowledgeBaseId: kbId,
    documentKey,
    version: 1,
    name,
    source: {
      type: input.source?.type === 'url' ? 'url' : 'text',
      filename: input.source?.filename ?? name,
      ...(input.source?.url ? { url: input.source.url } : {}),
    },
    preview: encryptChunkText(text.slice(0, 200) + (text.length > 200 ? '...' : '')),
    createdAt: now,
  }
  const db = await getDb()
  try {
    await db.collection(KB_DOCUMENTS_COLLECTION).insertOne(row as never)
  } catch (err) {
    // Roll the chunks back: without the document row they would be orphans.
    await db.collection(KB_CHUNKS_COLLECTION).deleteMany({ documentId, userId }).catch(() => {})
    throw err
  }
  return { document: asDocVersion({ ...row }), chunks }
}

/**
 * Add a document from a URL: fetch the page text (SSRF-guarded, via
 * fetchUrlText) and ingest it as version 1. `fetchText` is injectable
 * so tests can pass a stub instead of touching the network; production
 * never passes one.
 */
export async function addUrlDocument(
  userId: string,
  kbId: string,
  input: { name: unknown; url: unknown },
  fetchText: (url: string) => Promise<string> = fetchUrlText,
): Promise<{ document: KbDocumentVersion; chunks: number }> {
  const url = typeof input.url === 'string' ? input.url.trim() : ''
  if (!url) throw new KbError(400, 'A URL is required.')
  let text: string
  try {
    text = await fetchText(url)
  } catch (err) {
    throw new KbError(400, err instanceof Error ? err.message : 'Could not fetch that URL.')
  }
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : url
  return addDocument(userId, kbId, { name, text, source: { type: 'url', url, filename: name } })
}

/**
 * Edit a document: inserts a NEW version row (version = max + 1) with
 * freshly embedded chunks. The old version rows and their chunks are kept
 * — a run can still pin them, and they stay listable.
 */
export async function editDocument(
  userId: string,
  kbId: string,
  documentKey: string,
  input: { text: unknown; name?: unknown },
): Promise<{ document: KbDocumentVersion; chunks: number }> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) throw new KbError(404, 'Knowledge base not found.')
  const text = assertDocumentText(input.text)
  const db = await getDb()
  const prior = (await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .find({ userId, knowledgeBaseId: kbId, documentKey })
    .sort({ version: -1 })
    .limit(1)
    .toArray()) as unknown as Array<Record<string, unknown>>
  if (prior.length === 0) throw new KbError(404, 'Document not found.')
  const prev = asDocVersion(prior[0])
  const version = prev.version + 1
  const name = input.name !== undefined ? cleanName(input.name, 'document name') : prev.name
  const documentObjectId = new ObjectId()
  const documentId = documentObjectId.toString()
  const chunks = await ingestVersionChunks(userId, kbId, documentKey, documentId, version, text)
  const row = {
    _id: documentObjectId,
    userId,
    knowledgeBaseId: kbId,
    documentKey,
    version,
    name,
    source: prev.source,
    preview: encryptChunkText(text.slice(0, 200) + (text.length > 200 ? '...' : '')),
    createdAt: new Date(),
  }
  try {
    await db.collection(KB_DOCUMENTS_COLLECTION).insertOne(row as never)
  } catch (err) {
    await db.collection(KB_CHUNKS_COLLECTION).deleteMany({ documentId, userId }).catch(() => {})
    throw err
  }
  return { document: asDocVersion({ ...row }), chunks }
}

export async function listDocuments(
  userId: string,
  kbId: string,
  options: { versions?: 'latest' | 'all' } = {},
): Promise<Array<KbDocumentVersion & { chunks: number }>> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) throw new KbError(404, 'Knowledge base not found.')
  const db = await getDb()
  const rows = (await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .find({ userId, knowledgeBaseId: kbId })
    .sort({ createdAt: -1 })
    .toArray()) as unknown as Array<Record<string, unknown>>
  const versions = rows.map(asDocVersion)
  const picked =
    options.versions === 'all'
      ? versions
      : Object.values(
          versions.reduce<Record<string, KbDocumentVersion>>((acc, doc) => {
            const current = acc[doc.documentKey]
            if (!current || doc.version > current.version) acc[doc.documentKey] = doc
            return acc
          }, {}),
        )
  const out: Array<KbDocumentVersion & { chunks: number }> = []
  for (const doc of picked) {
    const count = await db
      .collection(KB_CHUNKS_COLLECTION)
      .countDocuments({ documentId: String(doc._id), userId })
    out.push({ ...doc, chunks: count })
  }
  return out
}

export async function getDocumentVersions(
  userId: string,
  kbId: string,
  documentKey: string,
): Promise<KbDocumentVersion[]> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) throw new KbError(404, 'Knowledge base not found.')
  const db = await getDb()
  const rows = (await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .find({ userId, knowledgeBaseId: kbId, documentKey })
    .sort({ version: 1 })
    .toArray()) as unknown as Array<Record<string, unknown>>
  return rows.map(asDocVersion)
}

/** Delete a document: every version row and every chunk of every version. */
export async function deleteDocument(
  userId: string,
  kbId: string,
  documentKey: string,
): Promise<{ deleted: boolean; deletedVersions: number; deletedChunks: number }> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) throw new KbError(404, 'Knowledge base not found.')
  const db = await getDb()
  const doomed = await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .find({ userId, knowledgeBaseId: kbId, documentKey }, { projection: { _id: 1 } })
    .toArray()
  const chunkResult = await db
    .collection(KB_CHUNKS_COLLECTION)
    .deleteMany({ userId, knowledgeBaseId: kbId, documentKey })
  const docResult = await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .deleteMany({ userId, knowledgeBaseId: kbId, documentKey })
  if ((docResult.deletedCount ?? 0) === 0) throw new KbError(404, 'Document not found.')
  await purgeDocumentsFromAgents(db, userId, doomed.map((d) => String(d._id)))
  await releaseCapSlot(db, { userId, kind: 'kb_document' })
  return {
    deleted: true,
    deletedVersions: docResult.deletedCount ?? 0,
    deletedChunks: chunkResult.deletedCount ?? 0,
  }
}

/**
 * Resolve a version selector to the concrete document-version rows in
 * scope: for 'latest' the highest version of each documentKey, for a
 * number the rows carrying exactly that version. Callers pass the
 * returned ids to searchChunks as `documentIds`, so retrieval never sees
 * a superseded version unless it was explicitly pinned.
 */
export async function resolveKbDocumentIds(
  userId: string,
  kbId: string,
  version: KbVersionSelector,
): Promise<{ documentIds: string[]; versions: Record<string, number>; found: boolean }> {
  const kb = await getKnowledgeBase(userId, kbId)
  if (!kb) return { documentIds: [], versions: {}, found: false }
  const db = await getDb()
  const rows = (await db
    .collection(KB_DOCUMENTS_COLLECTION)
    .find({ userId, knowledgeBaseId: kbId })
    .toArray()) as unknown as Array<Record<string, unknown>>
  const docs = rows.map(asDocVersion)
  const picked: KbDocumentVersion[] = []
  if (version === 'latest') {
    const best = new Map<string, KbDocumentVersion>()
    for (const doc of docs) {
      const current = best.get(doc.documentKey)
      if (!current || doc.version > current.version) best.set(doc.documentKey, doc)
    }
    picked.push(...best.values())
  } else {
    picked.push(...docs.filter((doc) => doc.version === version))
  }
  const versions: Record<string, number> = {}
  for (const doc of picked) versions[doc.documentKey] = doc.version
  return {
    documentIds: picked.map((doc) => String(doc._id)),
    versions,
    found: true,
  }
}
