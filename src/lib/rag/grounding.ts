/**
 * RAG grounding rules shared by every retrieval caller (rag chat, rag query,
 * /api/execute, and the workflow RAG node).
 *
 * Two rules, both plain:
 *   1. A retrieved chunk only counts as grounding when its cosine similarity
 *      with the question is at least SIMILARITY_THRESHOLD. Below that the
 *      chunk is irrelevant text, not evidence, and must not be pasted into a
 *      prompt as if it supported the answer.
 *   2. A non-numeric topK means nothing — it defaults to 3 instead of
 *      silently producing zero hits (NaN used to flow into Math.min and then
 *      into `.slice(0, NaN)`).
 */

import type { ChunkHit } from './vectorStore'

/**
 * Minimum cosine similarity for a chunk to ground an answer.
 * MiniLM cosine scores for genuinely related text are typically well above
 * 0.3, while unrelated text scores near 0 or below; 0.30 is the floor that
 * keeps unrelated chunks out of the prompt without dropping real matches.
 */
export const SIMILARITY_THRESHOLD = 0.30

/** Keep only the hits that are similar enough to ground an answer. */
export function filterGroundedHits<T extends { similarity: number }>(hits: T[]): T[] {
  return hits.filter((hit) => typeof hit.similarity === 'number' && hit.similarity >= SIMILARITY_THRESHOLD)
}

/** True when at least one retrieved hit is similar enough to ground an answer. */
export function hasGrounding(hits: Array<{ similarity: number }>): boolean {
  return filterGroundedHits(hits).length > 0
}

/**
 * Parse a caller-supplied topK into a safe integer.
 * Non-numeric, missing, or out-of-range values fall back to 3 (clamped to
 * 1..50, matching the vector store's own ceiling).
 */
export function parseTopK(value: unknown, fallback = 3): number {
  if (value === null || value === undefined) return fallback
  // Only a real number or a numeric string means a topK. Number(true)=1,
  // Number([])=0 and Number({})=NaN used to turn junk payloads into a
  // silent topK of 1 instead of the fallback.
  if (typeof value !== 'number' && typeof value !== 'string') return fallback
  if (typeof value === 'string' && value.trim() === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(Math.round(n), 50))
}

/** True when a caller actually supplied a usable topK (vs absent/junk). */
export function hasUsableTopK(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
}

/**
 * Resolve the effective topK: an explicit usable request value wins,
 * else the saved workspace default, else 3 — the same precedence
 * /api/execute and the orchestrator already use, so every retrieval
 * surface honours the Settings choice identically.
 */
export function resolveTopK(requested: unknown, workspaceTopK: unknown): number {
  if (hasUsableTopK(requested)) return parseTopK(requested, 3)
  return parseTopK(workspaceTopK, 3)
}

/**
 * Combine ranked hits from several documents into the final topK.
 *
 * Two rules, both about not letting one document's near-duplicate
 * chunks answer a question that spans documents:
 *   1. De-duplicate: the same chunk row twice, or identical text in
 *      two documents, counts once (the higher-ranked copy wins).
 *   2. Soft per-document cap: in the first pass a document may take at
 *      most ceil(topK/2) slots, so a second relevant document always
 *      gets in when one exists in the candidate pool. Leftover slots
 *      then fill from the skipped hits in rank order, so a
 *      single-document base still returns a full topK.
 * The result is restored to rank order. Input must already be ranked
 * best-first; text may be ciphertext (vector store) — identical stored
 * text still de-duplicates, and the cap needs no text at all.
 */
export function selectDiverseHits<T extends { documentId?: string; chunkIndex?: number; text?: string }>(
  ranked: readonly T[],
  topK: number,
): T[] {
  const k = parseTopK(topK, 3)
  const seen = new Set<string>()
  const deduped: Array<{ hit: T; rank: number }> = []
  ranked.forEach((hit, rank) => {
    const textKey = typeof hit.text === 'string' && hit.text.trim()
      ? `text:${hit.text.trim().replace(/\s+/g, ' ').toLowerCase()}`
      : null
    const rowKey = hit.documentId !== undefined && hit.chunkIndex !== undefined
      ? `row:${hit.documentId}:${hit.chunkIndex}`
      : null
    if ((textKey && seen.has(textKey)) || (rowKey && seen.has(rowKey))) return
    if (textKey) seen.add(textKey)
    if (rowKey) seen.add(rowKey)
    deduped.push({ hit, rank })
  })
  if (deduped.length <= k) return deduped.map((entry) => entry.hit)

  const cap = Math.max(1, Math.ceil(k / 2))
  const perDoc = new Map<string, number>()
  const picked: Array<{ hit: T; rank: number }> = []
  const skipped: Array<{ hit: T; rank: number }> = []
  for (const entry of deduped) {
    const doc = entry.hit.documentId ?? ''
    const count = perDoc.get(doc) ?? 0
    if (picked.length < k && count < cap) {
      picked.push(entry)
      perDoc.set(doc, count + 1)
    } else {
      skipped.push(entry)
    }
  }
  for (const entry of skipped) {
    if (picked.length >= k) break
    picked.push(entry)
  }
  return picked.sort((a, b) => a.rank - b.rank).map((entry) => entry.hit)
}

/** Character budget for retrieved context pasted into an answer prompt. */
export const MAX_CONTEXT_CHARS = 12_000

/**
 * Trim ranked hits to a context budget by dropping the lowest-ranked
 * WHOLE chunks. A chunk is never cut mid-text (a half chunk reads as
 * evidence for things it does not say), and trimming stops at the
 * first chunk that does not fit rather than skipping to a smaller,
 * lower-ranked one. The top chunk is always kept whole, even if it
 * alone exceeds the budget — dropping it would fake "no evidence".
 */
export function trimToContextBudget<T extends { text: string }>(
  ranked: readonly T[],
  maxChars: number = MAX_CONTEXT_CHARS,
): T[] {
  const kept: T[] = []
  let used = 0
  for (const hit of ranked) {
    const cost = hit.text.length + 2
    if (kept.length > 0 && used + cost > maxChars) break
    kept.push(hit)
    used += cost
  }
  return kept
}

/**
 * Partial-evidence rule for grounded answer prompts: passages that
 * cover only part of a multi-part question must produce a partial
 * answer that names the uncovered part, never a complete-sounding
 * answer built on half the evidence.
 */
export const PARTIAL_EVIDENCE_RULE =
  'If the passages cover only part of the question, answer the part they cover and say plainly which part is not covered by the documents. Never present a partial answer as complete, and never fill the uncovered part from general knowledge.'

/** Message used whenever a grounded question has no documents to stand on. */
export const NO_DOCUMENTS_MESSAGE =
  'No documents have been added to the knowledge base yet. Upload a document first, then ask again — I will not guess from general knowledge when you asked a grounded question.'

/** Message used when documents exist but none of them answer the question. */
export const NO_RELEVANT_DOCUMENTS_MESSAGE =
  'The documents in the knowledge base do not contain an answer to this question, so I will not guess. Upload a document that covers it, or rephrase the question.'

function normaliseCitedName(raw: string): string {
  return raw.trim().replace(/^["'“”]+|["'“”]+$/g, '').replace(/[.,;:\s]+$/g, '').trim()
}

/**
 * Every `Source: <name>` mention in an answer, in order of first
 * appearance, de-duplicated case-insensitively. Pure function, no I/O.
 * Shared by `citedNamesAreReal` (citationPrompt.ts) and the post-answer
 * verification, so the citation extraction cannot drift between the
 * two.
 */
export function extractCitedNames(answerText: string): string[] {
  const cited: string[] = []
  const seen = new Set<string>()
  for (const match of (typeof answerText === 'string' ? answerText : '').matchAll(/Source:\s*([^\n\r]+)/gi)) {
    const name = normaliseCitedName(match[1] ?? '')
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase())
      cited.push(name)
    }
  }
  return cited
}

export type { ChunkHit }
