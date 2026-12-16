/**
 * Knowledge-base types (AF-016).
 *
 * A knowledge base (KB) is a named, user-owned container for documents.
 * The existing RAG pipeline is a single per-user base (`rag_documents` +
 * `rag_chunks`, userId-scoped, no KB id, no versions). This module layers
 * multi-KB management + versioning ON TOP of those two collections instead
 * of duplicating them:
 *
 * - `knowledge_bases` — one row per KB (userId, name, description).
 * - `rag_documents` — one row per document VERSION. A version row carries
 *   `knowledgeBaseId`, `documentKey` (stable across versions of the same
 *   document) and `version` (1, 2, 3, …). Legacy rows (written by
 *   /api/rag/upload before KBs existed) carry none of these fields and
 *   keep working exactly as before: they belong to no KB and are found
 *   only by unfiltered search.
 * - `rag_chunks` — chunk rows carry the same three fields, so a search can
 *   be scoped to one KB and one version without joining.
 *
 * Version semantics: editing a document never overwrites a row. It inserts
 * a new version row (version = max + 1, new _id) with freshly embedded
 * chunks. Old versions stay listable and searchable when pinned; `latest`
 * always means the highest version number per documentKey.
 */

export const KNOWLEDGE_BASES_COLLECTION = 'knowledge_bases'
export const KB_DOCUMENTS_COLLECTION = 'rag_documents'
export const KB_CHUNKS_COLLECTION = 'rag_chunks'

/** Longest KB name accepted (matches the document-name cap in the uploader). */
export const MAX_KB_NAME_CHARS = 100
/** Longest document text accepted for one version (same 20 MB cap as the uploader). */
export const MAX_KB_DOCUMENT_BYTES = 20 * 1024 * 1024
/** Longest chunk count accepted for one document version (same cap as the uploader). */
export const MAX_KB_DOCUMENT_CHUNKS = 500

export type KnowledgeBase = {
  _id: unknown
  userId: string
  name: string
  description?: string
  createdAt: Date
  updatedAt: Date
}

export type KbDocumentSource = {
  type: 'text' | 'url'
  filename?: string
  url?: string
}

/** One version of one document inside a KB. */
export type KbDocumentVersion = {
  _id: unknown
  userId: string
  knowledgeBaseId: string
  /** Stable across versions of the same document; the _id changes per version. */
  documentKey: string
  version: number
  name: string
  source: KbDocumentSource
  preview: string
  createdAt: Date
}

/** A version selector: a pinned number, or 'latest' (highest version per document). */
export type KbVersionSelector = 'latest' | number

export function normalizeVersionSelector(value: unknown): KbVersionSelector {
  if (value === undefined || value === null || value === '') return 'latest'
  if (typeof value === 'string' && value.trim().toLowerCase() === 'latest') return 'latest'
  const n = Number(value)
  if (Number.isInteger(n) && n >= 1) return n
  return 'latest'
}

export { isValidObjectIdString } from '@/lib/mongo/objectId'

