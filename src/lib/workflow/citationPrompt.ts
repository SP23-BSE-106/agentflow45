/**
 * Citation instructions + honest refusal for the support workflow's
 * answer node (Job 2 — S4/S5, D5).
 *
 * This module owns the SINGLE definition of `RetrievalOutcome` (frozen
 * coordinator-notes interface 7): Lane A imports the type from here —
 * it must not define a competing type. The import from Lane A is
 * type-only (`import type`), so no runtime cycle is created.
 *
 * `citationInstructions` returns self-contained instruction text that is
 * appended to the answer node's system prompt. It deliberately names no
 * internal fields, node types, or code concepts: the model only ever
 * sees plain language about the documents retrieved for the question.
 */

import type { EnrichedSource } from '../rag/sources'
import { extractCitedNames } from '../rag/grounding'

/**
 * What retrieval found for this question. Written by the RAG step into
 * the run-scoped context and read by the answer step — never as marker
 * text in the running state.
 */
export type RetrievalOutcome = {
  status: 'grounded' | 'no-relevant-chunks' | 'no-documents' | 'failed'
  /** Names of the documents that grounded the answer (empty unless grounded). */
  documentNames: string[]
}

/** The §2 honest refusal, verbatim (AgentFlow support prompt, §2). */
export const HONEST_REFUSAL =
  "I'm sorry, but I couldn't find sufficient information about this in the available AgentFlow documentation. I don't want to provide you with incorrect information."

/**
 * The §2 honest refusal, spoken in character by the named agent. The
 * wording is fixed — the sentence is first-person, so the agent's name
 * is the speaker, not part of the text. The parameter exists so callers
 * pass the speaking agent explicitly (Lane A) and a future wording
 * change can address the agent by name.
 */
export function honestRefusalText(agentName: string): string {
  void agentName
  return HONEST_REFUSAL
}

/**
 * Derive the retrieval outcome from what the RAG step already knows:
 * the grounded hits (after the similarity threshold), how many documents
 * the knowledge base holds, and any search/embedding error.
 * `documentCount` also accepts a boolean (true = documents exist) for
 * callers that only know whether the base is empty. Grounded hits carry
 * their document names when they were enriched first.
 */
export function deriveRetrievalOutcome(
  groundedHits: ReadonlyArray<{ documentName?: string | null }>,
  documentCount: number | boolean,
  error?: unknown,
): RetrievalOutcome {
  if (error !== undefined && error !== null) {
    return { status: 'failed', documentNames: [] }
  }
  if (groundedHits.length > 0) {
    const documentNames = [...new Set(groundedHits.map((hit) => hit.documentName).filter((name): name is string => typeof name === 'string' && name.trim() !== ''))]
    return { status: 'grounded', documentNames }
  }
  const count = typeof documentCount === 'boolean' ? (documentCount ? 1 : 0) : documentCount
  return count > 0
    ? { status: 'no-relevant-chunks', documentNames: [] }
    : { status: 'no-documents', documentNames: [] }
}

function distinctNames(sources: ReadonlyArray<EnrichedSource>): string[] {
  return [
    ...new Set(
      sources.map((source) => source.documentName).filter((name): name is string => typeof name === 'string' && name.trim() !== ''),
    ),
  ]
}

function refusalInstructions(outcome: RetrievalOutcome): string {
  const noDocuments =
    outcome.status === 'no-documents'
      ? 'No documents have been added to the knowledge base yet, so there is nothing to answer from.'
      : outcome.status === 'failed'
        ? 'Looking up the documentation failed, so there is nothing to answer from.'
        : 'The available documentation does not contain information that answers this question.'
  return [
    'Retrieval found no information you may answer from.',
    noDocuments,
    'Do not answer from general knowledge, and do not guess at prices, refund conditions, trial durations, subscription benefits, or company policies.',
    `Reply with this exact message, in character as the support agent: "${HONEST_REFUSAL}"`,
    'Do not add an explanation, an apology beyond that message, or a technical error.',
  ].join(' ')
}

/**
 * Instruction text appended to the answer node's system prompt.
 * - Grounded: cite as `Source: <Document name>` after each statement a
 *   retrieved document supports, only from the listed documents, never
 *   inventing a citation; conflicting documents are reported as
 *   inconsistent, not resolved by guessing.
 * - No relevant chunks / no documents / failed: instruct the §2 honest
 *   refusal in character, never an answer from general knowledge.
 */
export function citationInstructions(
  sources: ReadonlyArray<EnrichedSource>,
  retrievalOutcome: RetrievalOutcome,
): string {
  if (retrievalOutcome.status !== 'grounded') {
    return refusalInstructions(retrievalOutcome)
  }
  const names = distinctNames(sources)
  const documentList =
    names.length > 0
      ? `The documents retrieved for this question are: ${names.map((name) => `"${name}"`).join(', ')}.`
      : 'The retrieved passages come from documents whose names are not available.'
  return [
    'Answer only from the retrieved documentation for this question. Do not answer from general knowledge, and never invent prices, refund conditions, trial durations, subscription benefits, or company policies.',
    documentList,
    'After each statement that a retrieved document supports, add a citation in exactly this format: Source: <Document name> — using the document name as listed above, for example "Source: Billing Policy".',
    'Cite only documents listed above. Never write a citation naming a document that was not retrieved, and never invent a document name, section, or page number.',
    'If the retrieved documents disagree with each other, say that the documentation is inconsistent and explain what each one says, instead of choosing one side or guessing which is right.',
    'If no retrieved passage supports a statement, leave that statement out rather than answering it from general knowledge.',
  ].join(' ')
}

/** What `Source: <name>` mentions appear in an answer, and are they real? */
export type CitationCheck = {
  ok: boolean
  /** Document names cited in the answer, in order of first appearance. */
  cited: string[]
  /** Cited names that match no returned source (empty when ok). */
  invented: string[]
}

/**
 * Cross-check an answer's citations against the sources actually
 * returned (proof P7 helper). Pure function, no I/O. Extracts every
 * `Source: <name>` mention (via the shared extractor in
 * `src/lib/rag/grounding.ts`, the same one the post-answer
 * verification in `verifyAnswerGrounding` uses) and checks it against
 * the returned sources' document names (case-insensitive; a cited name
 * with no matching source is invented). Sources with no name can never
 * be cited by name.
 */
export function citedNamesAreReal(answerText: string, sources: ReadonlyArray<EnrichedSource>): CitationCheck {
  const cited = extractCitedNames(answerText)
  const real = new Set(
    sources.map((source) => source.documentName).filter((name): name is string => typeof name === 'string' && name.trim() !== '').map((name) => name.toLowerCase()),
  )
  const invented = cited.filter((name) => !real.has(name.toLowerCase()))
  return { ok: invented.length === 0, cited, invented }
}

/**
 * Post-answer verification (R4): the answer-side check every grounded
 * answer goes through after generation. Wraps `citedNamesAreReal` so
 * the citation cross-check is live code on the answer path, not a dead
 * helper: an invented citation fails the check, and the returned
 * `message` names the invented citation(s) in plain words for the
 * run/step record. `grounded` is false exactly when `invented` is
 * non-empty; an answer with no citations passes (nothing invented).
 * Pure function, no I/O.
 */
export type AnswerGroundingCheck = {
  /** False exactly when the answer invented at least one citation. */
  grounded: boolean
  /** Document names cited in the answer, in order of first appearance. */
  cited: string[]
  /** Cited names that match no retrieved source (empty when grounded). */
  invented: string[]
  /** Plain-words record of the failure, or null when the check passed. */
  message: string | null
}

export function verifyAnswerGrounding(
  answerText: string,
  sources: ReadonlyArray<EnrichedSource>,
): AnswerGroundingCheck {
  const check = citedNamesAreReal(answerText, sources)
  return {
    grounded: check.ok,
    cited: check.cited,
    invented: check.invented,
    message:
      check.ok
        ? null
        : `The answer cited a document that was not retrieved: ${check.invented.map((name) => `"${name}"`).join(', ')}. ` +
          'That citation was invented, so the answer is not presented as grounded.',
  }
}
