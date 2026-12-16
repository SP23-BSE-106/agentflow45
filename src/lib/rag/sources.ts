/**
 * Source enrichment for RAG answers (support workflow, Job 2 — S4/D5).
 *
 * `searchChunks` hits carry a `documentId` but no document name, so an
 * answer node cannot cite by name. This module joins each hit's
 * `documentId` to the `rag_documents` collection (owner-scoped by
 * `userId`) and resolves the stored document name. A missing or unknown
 * document yields `documentName: null` — a name is never invented, so a
 * downstream citation can only name a document that was really returned.
 *
 * Text is truncated to 300 chars, exactly as `runRagNode` truncates
 * sources today (`hit.text.slice(0, 300)`), so an already-truncated hit
 * passes through unchanged and a raw hit matches the runner's behaviour.
 * Hit order is preserved. No document content is logged.
 */

import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import type { ChunkHit } from './vectorStore'

const DOCUMENTS_COLLECTION = 'rag_documents'

/** The truncation `runRagNode` applies to source text today. */
export const SOURCE_TEXT_MAX_CHARS = 300

export type EnrichedSource = {
  text: string
  similarity: number
  documentId?: string
  documentName: string | null
  /** The KB the cited document version belongs to (absent for legacy documents). */
  knowledgeBaseId?: string
  /** Stable key across versions of the same document (absent for legacy documents). */
  documentKey?: string
  /** The version of the document this chunk belongs to (absent for legacy documents). */
  version?: number
  chunkIndex?: number
}

/** Minimal hit shape accepted: a `ChunkHit`, or any hit-like object. */
export type SourceHit = Pick<ChunkHit, 'text' | 'similarity'> & {
  documentId?: unknown
  chunkIndex?: unknown
}

function asDocumentId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asDocumentName(doc: Record<string, unknown> | null): string | null {
  if (!doc) return null
  // Upload stores the display name in `name` (see rag upload handler);
  // `source.filename` holds the same value and is the fallback for rows
  // written before `name` existed. Anything else is not a name.
  const name = doc.name
  if (typeof name === 'string' && name.trim()) return name
  const source = doc.source
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const filename = (source as Record<string, unknown>).filename
    if (typeof filename === 'string' && filename.trim()) return filename
  }
  return null
}

/**
 * Enrich hits with their document names. One `$in` query for all distinct
 * valid document ids; guests (`userId === 'guest'`) get no DB lookup at
 * all — a guest has no knowledge base, so every name is null.
 *
 * AF-016: the enriched source also carries the document's KB id,
 * documentKey, version and the hit's chunkIndex, so a citation can name
 * the exact version it came from. Legacy rows (no KB fields) leave those
 * absent — a missing version is never invented.
 */
export async function enrichSources(hits: readonly SourceHit[], userId: string): Promise<EnrichedSource[]> {
  const ids = hits.map((hit) => asDocumentId(hit.documentId))
  const names = new Map<string, string | null>()
  const kbMeta = new Map<string, { knowledgeBaseId?: string; documentKey?: string; version?: number }>()

  if (userId !== 'guest') {
    // rag_documents rows are keyed by ObjectId (the upload handler creates
    // one per document); chunks store its string form. Only ids that parse
    // as ObjectIds can match a row — anything else is unknown, never an
    // error, and resolves to null below.
    const objectIds = [...new Set(ids.filter((id): id is string => id !== undefined && ObjectId.isValid(id)))].map(
      (id) => new ObjectId(id),
    )
    if (objectIds.length > 0) {
      const db = await getDb()
      const docs = (await db
        .collection(DOCUMENTS_COLLECTION)
        .find({ _id: { $in: objectIds }, userId })
        .toArray()) as unknown as Array<Record<string, unknown>>
      for (const doc of docs) {
        const key = String(doc._id)
        if (!names.has(key)) names.set(key, asDocumentName(doc))
        if (!kbMeta.has(key)) {
          kbMeta.set(key, {
            ...(typeof doc.knowledgeBaseId === 'string' && doc.knowledgeBaseId
              ? { knowledgeBaseId: doc.knowledgeBaseId }
              : {}),
            ...(typeof doc.documentKey === 'string' && doc.documentKey
              ? { documentKey: doc.documentKey }
              : {}),
            ...(typeof doc.version === 'number' ? { version: doc.version } : {}),
          })
        }
      }
    }
  }

  return hits.map((hit, i) => {
    const documentId = ids[i]
    const meta = documentId !== undefined ? kbMeta.get(documentId) : undefined
    const chunkIndex = typeof hit.chunkIndex === 'number' ? hit.chunkIndex : undefined
    return {
      text: String(hit.text ?? '').slice(0, SOURCE_TEXT_MAX_CHARS),
      similarity: hit.similarity,
      ...(documentId !== undefined ? { documentId } : {}),
      documentName: documentId !== undefined ? (names.get(documentId) ?? null) : null,
      ...(meta?.knowledgeBaseId ? { knowledgeBaseId: meta.knowledgeBaseId } : {}),
      ...(meta?.documentKey ? { documentKey: meta.documentKey } : {}),
      ...(typeof meta?.version === 'number' ? { version: meta.version } : {}),
      ...(chunkIndex !== undefined ? { chunkIndex } : {}),
    }
  })
}
