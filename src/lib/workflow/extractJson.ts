/**
 * Lenient JSON-object extractor (kill-invalid-payload, K2).
 *
 * The old generate path did a naive fence-strip (leading ```json, trailing
 * ```) and then a bare JSON.parse, so any markdown fence in another shape,
 * any prose around the JSON, or one trailing comma killed the parse and the
 * whole attempt. This replaces that step: a reply that IS valid JSON must
 * never fail the parse again.
 *
 * Behaviour:
 * - Strips markdown fences anywhere in the text (```json, plain ```, any
 *   language tag, 3+ backticks, opening or closing, inline or on its own
 *   line) before looking for the object.
 * - Finds the outermost `{ ... }` by brace matching that is string-aware
 *   (braces inside JSON strings do not count, escaped quotes handled), so
 *   trailing prose after the closing brace is ignored.
 * - Tolerates trailing commas before `}` or `]` (string-aware: commas
 *   inside string values are never touched).
 * - If the first `{ ... }` candidate does not parse, later `{` starts are
 *   tried in order, so a stray closed brace-pair in the prose before the
 *   real JSON does not hide it. But an UNCLOSED outermost `{` ends the
 *   search at once with `truncated`: the JSON was cut off, and a later
 *   `{` that does close would only be a fragment of the cut-off object
 *   (e.g. `{"a":{"b":1}` must not return `{b: 1}` as the design) — never
 *   the object itself. At most 32 `{` starts are tried — a pathological
 *   input of thousands of bare braces stays linear-ish instead of
 *   quadratic.
 * - Failure reasons: `truncated` when braces are unclosed (the JSON was
 *   cut off), `no-json` when there is no `{` at all, `invalid` when a
 *   closed candidate was found but still fails to parse after the
 *   trailing-comma repair. When both a closed-but-invalid candidate and
 *   an unclosed one were seen, `invalid` wins: a closed candidate that
 *   fails to parse is concrete evidence of broken syntax (the repair
 *   pass, K3, applies), while a purely unclosed text is truncation.
 *
 * Pure function, no imports. Never throws on any input — empty string,
 * null bytes, huge input, unbalanced quotes, non-string values passed at
 * runtime all return a failure result instead.
 */

/** At most this many `{` starts are tried as candidates. */
const MAX_CANDIDATE_STARTS = 32

/**
 * Index of the `}` that closes the object starting at `start`, or -1 when
 * the braces never close. String-aware: braces inside `"..."` do not
 * count, and `\"` does not end the string.
 */
function matchBraces(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * The candidate with trailing commas removed, string-aware: a `,` is
 * dropped only when the next non-whitespace character outside a string
 * is `}` or `]`. Commas inside string values survive untouched.
 */
function stripTrailingCommas(candidate: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < candidate.length && /\s/.test(candidate[j])) j++
      if (j < candidate.length && (candidate[j] === '}' || candidate[j] === ']')) {
        continue
      }
      out += ch
      continue
    }
    out += ch
  }
  return out
}

/** Strict parse first, then one trailing-comma repair pass. */
function tryParse(candidate: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(candidate) }
  } catch {
    // Fall through to the repair pass.
  }
  try {
    return { ok: true, value: JSON.parse(stripTrailingCommas(candidate)) }
  } catch {
    return { ok: false }
  }
}

/** Named result type (shared with handler.ts, Job 10 Lane B). */
export type ExtractJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'truncated' | 'no-json' | 'invalid'; raw: string }

export function extractJsonObject(text: string): ExtractJsonResult {
  if (typeof text !== 'string') {
    return { ok: false, reason: 'no-json', raw: '' }
  }
  try {
    // Strip markdown fences anywhere: ``` plus an optional language tag
    // and trailing spaces/tabs. A fence on its own line leaves its
    // newline behind; an inline fence leaves the content behind.
    const unfenced = text.replace(/`{3,}[ \t]*[A-Za-z0-9_-]*[ \t]*/g, '')
    let sawClosedInvalid = false
    let sawUnclosed = false
    let tried = 0
    // End index of the most recent candidate that closed but failed to
    // parse. A `{` inside that span is a fragment of the broken outer
    // object, never the design itself — e.g. a design whose top-level
    // key is unquoted still contains a perfectly valid nested
    // `workflow` object, and handing that back as the design would
    // skip the repair pass and fail validation instead. Only a `{`
    // starting AFTER a failed span is a new top-level candidate (a
    // stray `{...}` pair in prose before the real JSON).
    let blockedUntil = -1
    for (let i = 0; i < unfenced.length && tried < MAX_CANDIDATE_STARTS; i++) {
      if (unfenced[i] !== '{') continue
      if (i <= blockedUntil) continue
      tried++
      const end = matchBraces(unfenced, i)
      if (end === -1) {
        // The outermost `{` never closes: the JSON was cut off. A
        // later `{` that does close would only be a fragment of the
        // cut-off object, never the object itself — so this is
        // truncation, not a cue to keep looking. An unclosed `{` seen
        // only after a closed candidate just records the fact; the
        // closed candidate's verdict (invalid) decides below.
        if (tried === 1) return { ok: false, reason: 'truncated', raw: text }
        sawUnclosed = true
        continue
      }
      const parsed = tryParse(unfenced.slice(i, end + 1))
      if (parsed.ok) return { ok: true, value: parsed.value }
      sawClosedInvalid = true
      blockedUntil = Math.max(blockedUntil, end)
    }
    if (sawClosedInvalid) return { ok: false, reason: 'invalid', raw: text }
    if (sawUnclosed) return { ok: false, reason: 'truncated', raw: text }
    return { ok: false, reason: 'no-json', raw: text }
  } catch {
    // Backstop: this function never throws, whatever the input.
    return { ok: false, reason: 'invalid', raw: text }
  }
}
