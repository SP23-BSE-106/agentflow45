/**
 * Text Chunker Helper for RAG Module
 * Segments document text into search-optimized chunks with token overlap.
 *
 * Boundary choice (combine audit): the old code took whichever of
 * '.', '\n' or ' ' appeared LAST in the second half of the window, so a
 * plain space inside the next sentence/row/item beat an earlier sentence
 * end, paragraph break, table-row end or list-item end — chunks routinely
 * ended mid-sentence, mid-row and with a bare '-' list marker, and a
 * boundary just before the window midpoint was invisible, causing
 * avoidable mid-word hard cuts. It also read options with `||`, so
 * overlap=0 silently became 50, chunkSize=0/NaN became 500, a negative
 * chunkSize looped forever, overlap >= chunkSize (or a small chunkSize
 * with the default overlap) dropped the document tail via the
 * `startIndex >= text.length - overlap` exit, a boundary sitting exactly
 * at the window end produced a chunkSize+1 chunk, and the overlap restart
 * landed mid-word ("ord5 word6 ...").
 *
 * Now: options are validated (integers, chunkSize >= 1,
 * 0 <= overlap < chunkSize — anything else throws instead of silently
 * mangling the document), and every candidate boundary in the window is
 * scored by kind plus how full the chunk would be:
 * paragraph break > table-row/list-item end (and break-before-heading)
 * > sentence end (. ! ? …, decimals/abbreviations excluded) > line break
 * > clause (';') > word boundary. Candidates that would fill less than
 * 30% of the chunk are ineligible, so a short first sentence never
 * produces a near-empty chunk; with no eligible candidate the cut is
 * hard (a single token longer than the chunk). A chunk never ends on a
 * heading line or a table header/separator (orphaned from its body/rows)
 * when any other boundary exists. The overlap restart is snapped to a
 * sentence/line/word start, so the repeated tail starts cleanly instead
 * of mid-word (actual overlap <= requested, except a bounded snap-back
 * of less than one word when the overlap region holds no boundary).
 * Empty/whitespace-only chunks are dropped, no chunk exceeds chunkSize,
 * and the tail is always kept: the loop ends only when a chunk reaches
 * the end of the text.
 *
 * Cost: each chunk scans its own window once — O(chunkSize) per chunk,
 * the same bound the previous linear-time fix established; no
 * whole-prefix `lastIndexOf` scans.
 */

export interface ChunkOptions {
  chunkSize?: number // Max characters per chunk (default: 500)
  overlap?: number   // Overlap characters between chunks (default: 50, may be 0)
}

const WEIGHT_PARAGRAPH = 1.15
const WEIGHT_STRUCTURAL = 1.1
const WEIGHT_SENTENCE = 0.65
const WEIGHT_LINE = 0.35
const WEIGHT_CLAUSE = 0.15
const WEIGHT_WORD = 0
/** A boundary filling less than this fraction of the chunk is not used. */
const MIN_FILL = 0.3

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'vs', 'etc', 'approx',
  'fig', 'vol', 'pp', 'ed', 'al', 'no', 'st', 'inc', 'ltd', 'co',
])

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0'
}

function skipWhitespace(text: string, index: number): number {
  let i = index
  while (i < text.length && (isSpace(text[i]) || text[i] === '\n')) i += 1
  return i
}

/** True when the '.' at `index` ends an abbreviation/initial, not a sentence. */
function isAbbreviationPeriod(text: string, index: number): boolean {
  let start = index
  while (start > 0 && index - start < 12 && /[A-Za-z.]/.test(text[start - 1])) start -= 1
  const token = text.slice(start, index)
  if (!token) return false
  if (token.includes('.')) return true // e.g. / i.e. / U.S.
  if (token.length === 1) return true // an initial: "J. Smith"
  return ABBREVIATIONS.has(token.toLowerCase())
}

function isTableSeparator(line: string): boolean {
  return /^\|?[\s:|-]+\|?$/.test(line) && line.includes('-')
}

/**
 * Pick the best boundary end position in (start, endLimit], or null when
 * no eligible boundary exists (caller hard-cuts). The chunk is
 * text.slice(start, pos).
 */
function chooseBoundary(text: string, start: number, endLimit: number, chunkSize: number): number | null {
  const minPos = start + Math.ceil(chunkSize * MIN_FILL)
  let bestPos: number | null = null
  let bestScore = -Infinity
  const consider = (pos: number, weight: number) => {
    if (pos < minPos || pos <= start || pos > endLimit) return
    const score = weight + (pos - start) / chunkSize
    if (score >= bestScore) {
      bestScore = score
      bestPos = pos
    }
  }

  // Start of the line the window opens on, when known (-1 = mid-line).
  let lineStart = start === 0 || text[start - 1] === '\n' ? start : -1

  for (let i = start; i < endLimit; i += 1) {
    const ch = text[i]

    // Break BEFORE a heading that starts inside the window, so the
    // heading travels with its body in the next chunk.
    if (i === lineStart && i > start && ch === '#' && /^#{1,6}[ \t]/.test(text.slice(i, i + 8))) {
      consider(i, WEIGHT_STRUCTURAL)
    }

    if (ch === '\n') {
      const line = lineStart >= 0 ? text.slice(lineStart, i).trim() : ''
      const isHeading = /^#{1,6}([ \t]|$)/.test(line)
      // Peek at the next line: a table header is orphaned if the chunk
      // ends before its separator row, and a separator is orphaned if
      // the chunk ends before its data rows.
      // Bounded peek (never indexOf over the rest of the document —
      // that would reintroduce a whole-tail scan per newline).
      const peek = text.slice(i + 1, i + 202)
      const peekEnd = peek.indexOf('\n')
      const nextLine = (peekEnd === -1 ? peek : peek.slice(0, peekEnd)).trim()
      const orphaned =
        isHeading || isTableSeparator(line) || (line.startsWith('|') && isTableSeparator(nextLine))

      if (!orphaned) {
        // Paragraph break: this newline plus a following blank line.
        let j = i + 1
        while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j += 1
        if (text[j] === '\n') {
          consider(i, WEIGHT_PARAGRAPH)
        } else if (line.startsWith('|') || /^([-*+]|\d+[.)])[ \t]/.test(line)) {
          // Table row or list item ends here — do not shred it.
          consider(i, WEIGHT_STRUCTURAL)
        } else {
          consider(i, WEIGHT_LINE)
        }
      }
      lineStart = i + 1
      continue
    }

    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      // Sentence end, allowing closing quotes/brackets after the mark.
      let j = i + 1
      while (j < endLimit && '"\'”’)\]}'.includes(text[j])) j += 1
      const followedBySpace = j >= text.length || isSpace(text[j]) || text[j] === '\n'
      if (followedBySpace && !(ch === '.' && isAbbreviationPeriod(text, i))) {
        consider(j, WEIGHT_SENTENCE)
      }
      continue
    }

    if (ch === ';' && i + 1 < text.length && isSpace(text[i + 1])) {
      consider(i + 1, WEIGHT_CLAUSE)
      continue
    }

    if (isSpace(ch)) {
      consider(i, WEIGHT_WORD)
    }
  }

  return bestPos
}

/**
 * Where the next chunk starts when overlap is requested: end - overlap,
 * snapped forward to the next sentence, line or word start inside the
 * overlap region so the repeated tail never begins mid-word. The actual
 * overlap is therefore <= the requested overlap. Returns `end` (no
 * overlap this step) when the chunk was too short to overlap and still
 * make progress — coverage is preserved either way, with no gap.
 */
function overlapStart(text: string, start: number, end: number, overlap: number): number {
  const raw = end - overlap
  if (raw <= start) return end
  const region = text.slice(raw, end)

  const sentence = /[.!?…]["'”’)\]}]*\s+/.exec(region)
  if (sentence) {
    const next = raw + sentence.index + sentence[0].length
    if (next < end) return next
  }
  const newline = region.indexOf('\n')
  if (newline !== -1) {
    const next = raw + newline + 1
    if (next < end && text.slice(next, end).trim().length > 0) return next
  }
  for (let i = 0; i < region.length; i += 1) {
    if (isSpace(region[i]) || region[i] === '\n') {
      let next = raw + i
      while (next < end && (isSpace(text[next]) || text[next] === '\n')) next += 1
      if (next < end) return next
      break
    }
  }
  // No boundary inside the overlap: the restart would land mid-word
  // (e.g. overlap 4 inside "eight" -> next chunk starts "ight").
  // Snap back to that word's start when it is close (actual overlap
  // then exceeds the request by less than one word, bounded at 2x).
  // (The whitespace itself may sit one char before the 2x bound; the
  // restart after it is what must stay within the bound.)
  const backLimit = Math.max(start, end - overlap * 2 - 1)
  for (let i = raw - 1; i >= backLimit; i -= 1) {
    if (isSpace(text[i]) || text[i] === '\n') return i + 1
  }
  // One long token with no nearby boundary: exact char overlap.
  return raw
}

export function chunkText(text: string, options: ChunkOptions = {}): string[] {
  const chunkSize = options.chunkSize === undefined ? 500 : options.chunkSize
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError(`chunkSize must be a positive integer, received ${String(options.chunkSize)}`)
  }
  // An unspecified overlap defaults to 50, scaled down for small chunks
  // so chunkText(text, { chunkSize: 40 }) stays usable; an explicitly
  // invalid overlap still throws below instead of being silently fixed.
  const overlap =
    options.overlap === undefined ? Math.min(50, Math.floor(chunkSize / 10)) : options.overlap
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= chunkSize) {
    throw new RangeError(
      `overlap must be an integer with 0 <= overlap < chunkSize (${chunkSize}), received ${String(options.overlap)}`,
    )
  }

  if (!text || text.trim().length === 0) return []
  const trimmed = text.trim()
  if (trimmed.length <= chunkSize) return [trimmed]

  const chunks: string[] = []
  let start = skipWhitespace(text, 0)

  while (start < text.length) {
    if (text.length - start <= chunkSize) {
      const tail = text.slice(start).trim()
      if (tail.length > 0) chunks.push(tail)
      break
    }

    const endLimit = start + chunkSize
    let end = chooseBoundary(text, start, endLimit, chunkSize)
    if (end === null) {
      end = endLimit
      // Never split a surrogate pair on a hard cut.
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff && end - 1 > start) end -= 1
    }

    const chunk = text.slice(start, end).trim()
    if (chunk.length > 0) chunks.push(chunk)
    if (end >= text.length) break

    const next = overlap === 0 ? end : overlapStart(text, start, end, overlap)
    // Progress is guaranteed: next > start (overlapStart falls back to
    // end, and end > start), and skipping whitespace only moves forward.
    start = skipWhitespace(text, next > start ? next : end)
  }

  return chunks
}
