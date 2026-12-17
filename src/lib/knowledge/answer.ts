/**
 * Grounded answers from one knowledge base (AF-016).
 *
 * Runs hybrid search, then asks the LLM to answer ONLY from the grounded
 * chunks. Every grounded answer carries its citations — document name +
 * document id + chunk index + KB version + both scores — so a reader can
 * check every fact against the chunk it came from. An answer with no
 * supporting chunk never invents a citation: it says plainly that the
 * KB does not cover the question (reusing the existing RAG refusal
 * messages, so the two KB surfaces refuse in the same words).
 *
 * The LLM call is the same `chatCompletion` the RAG chat handler uses
 * (faked as TEST-LLM-ANSWER in phase 3). When no provider answers, the
 * fallback shows the matched passages verbatim instead of inventing an
 * answer — same contract as the chat handler.
 */

import { chatCompletion } from '@/lib/llm'
import { generateEmbedding } from '@/lib/rag/embeddings'
import {
  NO_DOCUMENTS_MESSAGE,
  NO_RELEVANT_DOCUMENTS_MESSAGE,
  PARTIAL_EVIDENCE_RULE,
  SIMILARITY_THRESHOLD,
  trimToContextBudget,
} from '@/lib/rag/grounding'
import { hybridSearch, type HybridHit } from './hybridSearch'
import type { KbVersionSelector } from './types'

export type KbCitation = {
  documentId: string
  documentKey?: string
  documentName: string | null
  knowledgeBaseId?: string
  /** The KB version the cited chunk belongs to. */
  version?: number
  chunkIndex: number
  text: string
  vectorScore: number | null
  keywordScore: number
  fusedScore: number
}

export type KbAnswer = {
  question: string
  answer: string
  grounded: boolean
  citations: KbCitation[]
  model: string | null
  provider: string | null
  debugInfo: {
    chunksFound: number
    groundedFound: number
    /** Grounded chunks actually put in the prompt after budget trim. */
    contextUsed: number
    similarityThreshold: number
    engine: string
  }
}

function toCitation(hit: HybridHit): KbCitation {
  return {
    documentId: hit.documentId,
    ...(hit.documentKey ? { documentKey: hit.documentKey } : {}),
    documentName: hit.documentName,
    ...(hit.knowledgeBaseId ? { knowledgeBaseId: hit.knowledgeBaseId } : {}),
    ...(typeof hit.version === 'number' ? { version: hit.version } : {}),
    chunkIndex: hit.chunkIndex,
    // Preview only, marked when cut — the prompt gets the whole chunk.
    text: hit.text.length > 300 ? `${hit.text.slice(0, 300)}...` : hit.text,
    vectorScore: hit.vectorScore,
    keywordScore: hit.keywordScore,
    fusedScore: hit.fusedScore,
  }
}

export async function answerKbQuestion(options: {
  userId: string
  knowledgeBaseId: string
  question: string
  version?: KbVersionSelector
  topK?: number
}): Promise<KbAnswer> {
  const question = String(options.question ?? '').trim()
  const queryVector = await generateEmbedding(question)
  const outcome = await hybridSearch({
    userId: options.userId,
    query: question,
    queryVector,
    knowledgeBaseId: options.knowledgeBaseId,
    version: options.version ?? 'latest',
    topK: options.topK,
  })

  const groundedHits = outcome.hits.filter((hit) => hit.grounded)
  const debugInfo = {
    chunksFound: outcome.hits.length,
    groundedFound: groundedHits.length,
    contextUsed: 0,
    similarityThreshold: SIMILARITY_THRESHOLD,
    engine: `hybrid/${outcome.vectorEngine}`,
  }

  if (outcome.empty) {
    return {
      question,
      answer: NO_DOCUMENTS_MESSAGE,
      grounded: false,
      citations: [],
      model: null,
      provider: null,
      debugInfo,
    }
  }
  if (groundedHits.length === 0) {
    return {
      question,
      answer: NO_RELEVANT_DOCUMENTS_MESSAGE,
      grounded: false,
      citations: [],
      model: null,
      provider: null,
      debugInfo,
    }
  }

  // Budget-trim whole lowest-ranked chunks; citations are built from
  // the SAME trimmed list that goes into the prompt, so a citation can
  // never name a chunk the model was not shown (or vice versa).
  const usedHits = trimToContextBudget(groundedHits)
  debugInfo.contextUsed = usedHits.length
  const citations = usedHits.map(toCitation)
  const context = usedHits
    .map(
      (hit, i) =>
        `[Passage ${i + 1} — ${hit.documentName ?? 'Untitled document'}${typeof hit.version === 'number' ? ` (version ${hit.version})` : ''}, chunk ${hit.chunkIndex + 1}]:\n${hit.text}`,
    )
    .join('\n\n')
  const systemPrompt =
    'You are a helpful AI assistant. Answer the user\'s question using ONLY the passages below as context. ' +
    'Cite each fact as [document name, chunk N] using the passage labels given. ' +
    'If the answer is not in the passages, say so clearly instead of guessing. ' +
    `${PARTIAL_EVIDENCE_RULE}\n\n` +
    `--- KNOWLEDGE BASE CONTEXT ---\n${context}\n--- END CONTEXT ---`

  const completion = await chatCompletion({ system: systemPrompt, prompt: question })
  const answer = completion.ok
    ? completion.text
    : `[LLM unavailable — showing matched content]\n\n${context}`

  return {
    question,
    answer,
    grounded: true,
    citations,
    model: completion.model,
    provider: completion.provider,
    debugInfo,
  }
}
