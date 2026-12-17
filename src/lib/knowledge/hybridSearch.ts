/**
 * Hybrid search (AF-016): keyword + vector, fused by reciprocal rank.
 *
 * Two independent legs, neither faked:
 * - Vector leg: the existing `searchChunks` (local MiniLM embedding +
 *   Atlas ANN / exact-cosine fallback). Its scores are real cosines; it
 *   already drops hits below SIMILARITY_THRESHOLD (0.30) at the single
 *   retrieval choke point.
 * - Keyword leg: token-overlap scoring WITHOUT reading chunk text — each
 *   row's `tokenHashes` are scored via `keywordScoreHashes` (exact same
 *   semantics as the plaintext scorer, zero decrypts); pre-fix rows with
 *   no `tokenHashes` fall back to `keywordScore` on the dual-read
 *   decrypted text. Keyword-only hits are decrypted AFTER the final
 *   topK slice, so at most topK decrypts happen per search.
 *   `keywordScore` is the fraction of distinct query tokens the chunk
 *   contains (0..1) — a real count, never a made-up vector score.
 *
 * Fusion is reciprocal rank fusion (RRF, k=60): a chunk's fused score is
 * the sum of 1/(60 + rank) over the legs it appears in, so a chunk that
 * ranks well in both legs beats one that ranks well in only one. Ranks
 * are 0-based within each leg.
 *
 * Grounding: a hit grounds an answer when its vector score is at or
 * above SIMILARITY_THRESHOLD, OR its keyword score is at or above
 * KEYWORD_GROUND_THRESHOLD (0.5 — at least half the question's words
 * appear in the chunk). A keyword-only hit can therefore ground an
 * answer when the embedding is unavailable, but a thin keyword overlap
 * (below 0.5) never grounds on its own.
 *
 * Version scoping: with a knowledgeBaseId, only the resolved version's
 * chunks are in scope (`latest` = highest version per documentKey, or a
 * pinned number) — resolved by `resolveKbDocumentIds` and passed to
 * searchChunks as `documentIds`. Without a KB, the search covers the
 * caller's whole base, exactly as the existing RAG search does (legacy
 * documents have no KB and no version).
 */

import { getDb } from '@/lib/mongo/mongo'
import { searchChunks } from '@/lib/rag/vectorStore'
import { decryptChunkText, keywordScoreHashes, tokenize } from '@/lib/rag/chunkCrypto'
import { SIMILARITY_THRESHOLD, parseTopK, selectDiverseHits } from '@/lib/rag/grounding'
import { enrichSources } from '@/lib/rag/sources'
import { resolveKbDocumentIds, KbError } from './store'
import { KB_CHUNKS_COLLECTION, type KbVersionSelector } from './types'

/** RRF constant: 1 / (k + rank). */
export const RRF_K = 60
/** A keyword hit needs at least this overlap to enter the fusion at all. */
export const KEYWORD_CANDIDATE_FLOOR = 0.2
/** A keyword hit grounds an answer on its own at or above this overlap. */
export const KEYWORD_GROUND_THRESHOLD = 0.5

/** Fraction of distinct query tokens present in the chunk text (0..1). */
export function keywordScore(queryTokens: string[], chunkText: string): number {
  if (queryTokens.length === 0) return 0
  const chunkTokens = new Set(tokenize(chunkText))
  let matched = 0
  for (const token of queryTokens) if (chunkTokens.has(token)) matched += 1
  return matched / queryTokens.length
}

export type HybridHit = {
  id: string
  documentId: string
  documentKey?: string
  documentName: string | null
  knowledgeBaseId?: string
  /** The version of the document this chunk belongs to. */
  version?: number
  chunkIndex: number
  text: string
  /** Real cosine similarity, or null when the chunk came from the keyword leg only. */
  vectorScore: number | null
  /** Fraction of distinct query tokens in the chunk (0..1). */
  keywordScore: number
  /** RRF fused score. */
  fusedScore: number
  grounded: boolean
}

export type HybridSearchOutcome = {
  hits: HybridHit[]
  /** True when at least one hit grounds an answer. */
  grounded: boolean
  /** True when the scope holds no documents at all. */
  empty: boolean
  /** Which engine answered the vector leg. */
  vectorEngine: 'vector-search' | 'exact-cosine'
}

function isGrounded(hit: { vectorScore: number | null; keywordScore: number }): boolean {
  return (
    (typeof hit.vectorScore === 'number' && hit.vectorScore >= SIMILARITY_THRESHOLD) ||
    hit.keywordScore >= KEYWORD_GROUND_THRESHOLD
  )
}

export async function hybridSearch(options: {
  userId: string
  query: string
  queryVector: number[]
  knowledgeBaseId?: string
  version?: KbVersionSelector
  topK?: number
}): Promise<HybridSearchOutcome> {
  const userId = String(options.userId)
  // Callers pass a resolved topK (explicit > workspace); the bare
  // fallback is 3, the same default every other surface uses — the
  // old 5 made knowledge search retrieve more than Settings said.
  const topK = parseTopK(options.topK, 3)
  const queryTokens = tokenize(options.query)
  const version: KbVersionSelector = options.version ?? 'latest'

  let documentIds: string[] | undefined
  if (options.knowledgeBaseId) {
    const resolved = await resolveKbDocumentIds(userId, options.knowledgeBaseId, version)
    if (!resolved.found) throw new KbError(404, 'Knowledge base not found.')
    documentIds = resolved.documentIds
    if (documentIds.length === 0) {
      return { hits: [], grounded: false, empty: true, vectorEngine: 'exact-cosine' }
    }
  }

  // ── Vector leg (existing retrieval, real cosine scores) ───────────────
  const vectorOutcome = await searchChunks({
    userId,
    queryVector: options.queryVector,
    topK: Math.min(topK * 3, 50),
    ...(documentIds ? { documentIds } : {}),
  })

  // ── Keyword leg (token overlap over the chunks in scope) ──────────────
  // Scores WITHOUT reading chunk text: each row's `tokenHashes` (sorted
  // SHA-256 of its tokens) is scored via `keywordScoreHashes` — zero
  // decrypts, exact same semantics as the plaintext scorer. Legacy rows
  // (pre-fix, no `tokenHashes`) fall back to `keywordScore` on the
  // dual-read `decryptChunkText` value — plaintext passes through
  // untouched, so the fallback costs zero scrypt for plaintext rows.
  const db = await getDb()
  const keywordFilter: Record<string, unknown> = { userId }
  if (documentIds) keywordFilter.documentId = { $in: documentIds }
  const scopeChunks = (await db
    .collection(KB_CHUNKS_COLLECTION)
    .find(keywordFilter)
    .toArray()) as unknown as Array<Record<string, unknown>>

  type Scored = { id: string; documentId: string; chunkIndex: number; text: string; score: number }
  const keywordRanked: Scored[] = scopeChunks
    .map((chunk) => {
      const storedText = String(chunk.text ?? '')
      const tokenHashes = chunk.tokenHashes
      const score = Array.isArray(tokenHashes)
        ? keywordScoreHashes(queryTokens, tokenHashes as string[])
        : keywordScore(queryTokens, decryptChunkText(storedText))
      return {
        id: String(chunk._id),
        documentId: String(chunk.documentId ?? ''),
        chunkIndex: typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : 0,
        text: storedText,
        score,
      }
    })
    .filter((hit) => hit.score >= KEYWORD_CANDIDATE_FLOOR)
    .sort((a, b) => b.score - a.score)
    // Candidate pool scales with topK: a fixed 10 silently capped any
    // topK above 10 on the keyword leg (and starved the diverse
    // combine of a second document ranked just below the cut).
    .slice(0, Math.min(50, Math.max(10, topK * 3)))

  // ── RRF fusion ────────────────────────────────────────────────────────
  type Fused = {
    id: string
    documentId: string
    chunkIndex: number
    text: string
    vectorScore: number | null
    keywordScore: number
    fusedScore: number
  }
  const fused = new Map<string, Fused>()
  vectorOutcome.hits.forEach((hit, rank) => {
    fused.set(hit.id, {
      id: hit.id,
      documentId: hit.documentId,
      chunkIndex: hit.chunkIndex,
      text: hit.text,
      vectorScore: hit.similarity,
      keywordScore: keywordScore(queryTokens, hit.text),
      fusedScore: 1 / (RRF_K + rank),
    })
  })
  keywordRanked.forEach((hit, rank) => {
    const existing = fused.get(hit.id)
    if (existing) {
      existing.fusedScore += 1 / (RRF_K + rank)
      existing.keywordScore = hit.score
    } else {
      fused.set(hit.id, {
        id: hit.id,
        documentId: hit.documentId,
        chunkIndex: hit.chunkIndex,
        text: hit.text,
        vectorScore: null,
        keywordScore: hit.score,
        fusedScore: 1 / (RRF_K + rank),
      })
    }
  })

  // Diverse combine over the fused ranking: de-duplicate and soft-cap
  // per document, same rule as the vector store, so one document
  // cannot crowd another out of a multi-document answer.
  const ranked = selectDiverseHits(
    [...fused.values()].sort(
      (a, b) =>
        b.fusedScore - a.fusedScore ||
        (b.vectorScore ?? -1) - (a.vectorScore ?? -1) ||
        b.keywordScore - a.keywordScore,
    ),
    topK,
  )

  // ── Decrypt keyword-only hits (at most topK decrypts) ────────────────
  // Vector-leg hits already arrive with decrypted text from searchChunks
  // (Lane A). A keyword-only hit still carries its stored text — ciphertext
  // for encrypted rows — so decrypt it now, AFTER ranking, so scoring and
  // fusion never pay a decrypt. Plaintext rows pass through untouched.
  for (const hit of ranked) {
    if (hit.vectorScore === null) {
      hit.text = decryptChunkText(hit.text)
    }
  }

  // ── Enrich with document name + KB + version (never invented) ─────────
  const enriched = await enrichSources(
    ranked.map((hit) => ({ text: hit.text, similarity: hit.vectorScore ?? 0, documentId: hit.documentId, chunkIndex: hit.chunkIndex })),
    userId,
  )

  const hits: HybridHit[] = ranked.map((hit, i) => {
    const source = enriched[i]
    return {
      id: hit.id,
      documentId: hit.documentId,
      ...(source?.documentKey ? { documentKey: source.documentKey } : {}),
      documentName: source?.documentName ?? null,
      ...(source?.knowledgeBaseId ? { knowledgeBaseId: source.knowledgeBaseId } : {}),
      ...(typeof source?.version === 'number' ? { version: source.version } : {}),
      chunkIndex: source?.chunkIndex ?? hit.chunkIndex,
      // Whole chunk text, never the 300-char source preview: the
      // answer context is built from hit.text, and a silently
      // truncated passage loses the chunk's tail mid-sentence.
      text: hit.text,
      vectorScore: hit.vectorScore,
      keywordScore: hit.keywordScore,
      fusedScore: hit.fusedScore,
      grounded: isGrounded(hit),
    }
  })

  return {
    hits,
    grounded: hits.some((hit) => hit.grounded),
    empty: false,
    vectorEngine: vectorOutcome.engine,
  }
}
