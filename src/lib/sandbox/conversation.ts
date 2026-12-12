/**
 * Sandbox conversation helpers (support workflow, Lane C).
 *
 * Pure functions — no React, no fetch, no keys — so the sandbox page and
 * the phase-3 case file share exactly the rules the UI applies:
 * history is capped, asked questions leave the chip row, history is sent
 * as {role, text} pairs, and source names are shown once each, in the
 * order the server returned them.
 *
 * The page owns the state (turns, asked-set, chips); these helpers only
 * transform it. Nothing here invents a question or a document name: an
 * empty input list gives an empty output list.
 */

/** One conversation turn, as the sandbox page keeps it in state. */
export type ChatTurn = {
  role: 'user' | 'assistant'
  text: string
}

/** What the server receives as `history` on POST /api/execute. */
export type HistoryTurn = {
  role: 'user' | 'assistant'
  text: string
}

/** A RAG source as returned by POST /api/execute (Lane B adds documentName). */
export type ExecuteSource = {
  documentName?: string | null
  [key: string]: unknown
}

/**
 * Keep only the last `n` turns (default 10), in their original order.
 * Returns a new array; the input is never mutated. A non-positive `n`
 * keeps nothing.
 */
export function capHistory<T>(turns: readonly T[], n = 10): T[] {
  if (n <= 0) return []
  if (turns.length <= n) return [...turns]
  return turns.slice(turns.length - n)
}

/**
 * Drop every suggestion the user has already asked, keeping the rest in
 * their original order. Returns a new array; neither input is mutated.
 */
export function removeAsked(
  suggestions: readonly string[],
  asked: ReadonlySet<string>,
): string[] {
  return suggestions.filter((suggestion) => !asked.has(suggestion))
}

/**
 * Map the page's message state to the {role, text} pairs sent as
 * `history`. Any role that is not 'user' is treated as the assistant's
 * (the page only ever stores those two roles).
 */
export function toHistoryPayload(
  turns: readonly { role: string; text: string }[],
): HistoryTurn[] {
  return turns.map((turn) => ({
    role: turn.role === 'user' ? 'user' : 'assistant',
    text: turn.text,
  }))
}

/**
 * The document names to show under an answer: the `documentName` of each
 * returned source, trimmed, with null/empty names dropped and repeats
 * removed, in the order the server returned them. A name the server did
 * not return can never appear here.
 */
export function dedupeSourceNames(
  sources: readonly ExecuteSource[] | null | undefined,
): string[] {
  if (!sources) return []
  const seen = new Set<string>()
  const names: string[] = []
  for (const source of sources) {
    const name = typeof source?.documentName === 'string' ? source.documentName.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}
