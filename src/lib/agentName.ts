/**
 * One definition of what an agent's name is.
 *
 * The create form, the builder's autosave and the API all decide names
 * independently, so they have to share this or one tier accepts what another
 * rejects (e.g. the builder happily writing "Untitled Draft" forever while the
 * create form refuses an empty string). Pure functions only — safe to call from
 * the browser, from a route handler and from the test suite.
 */

import { deriveName, extractExplicitName, isGenericAgentName } from './workflow/persona'

export { isGenericAgentName }

/**
 * Collapse whitespace, trim, cap the length. Never returns a half-name.
 *
 * Angle brackets and control characters are dropped on write: they carry
 * no meaning in a name, and a stored `<script>…</script>` name is a
 * stored-markup payload waiting for any renderer that does not escape
 * (React escapes by default, but a name also lands in run logs, exports
 * and titles). Dropping them here — the one function every name write
 * goes through (create, rename, autosave) — neutralises the payload at
 * the door instead of trusting every sink to escape it.
 */
export function cleanAgentName(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

/**
 * A name has to contain something a person would read as a name — a letter or
 * a digit. Otherwise "!!!", "🤖" or "──" sails through a `.trim()` check and
 * ends up as the agent's displayed title.
 */
export function isUsableAgentName(name: string): boolean {
  return /[\p{L}\p{N}]/u.test(name)
}

/** The key duplicates are compared on: case- and whitespace-insensitive. */
export function normalizeAgentName(raw: unknown): string {
  return cleanAgentName(raw).toLowerCase()
}

/** True when two names would be indistinguishable to a human scanning a list. */
export function isDuplicateAgentName(a: unknown, b: unknown): boolean {
  const left = normalizeAgentName(a)
  const right = normalizeAgentName(b)
  return left.length > 0 && left === right
}

/**
 * True when a caller-supplied name is the builder's placeholder rather
 * than a name a person chose: exactly "Untitled Draft", optionally with
 * the server's " (N)" suffix. Such a name is treated as "no name" — the
 * prompt is derived from instead, and it is never numbered further.
 */
export function isPlaceholderAgentName(raw: unknown): boolean {
  return /^untitled draft(\s*\(\d+\))?$/i.test(cleanAgentName(raw))
}

/**
 * A readable name derived from the prompt (agent-naming N1): an explicit
 * name the prompt itself gives (title line, build sentence, called /
 * named / quoted) wins; otherwise the word-bag derivation. Returns the
 * fallback only when the prompt carries no usable words at all, so a
 * made agent never falls back to a bare "Agent" or to the raw prompt.
 */
export function agentNameFromPrompt(prompt: unknown, fallback = 'New Agent'): string {
  const cleaned = cleanAgentName(prompt)
  if (!cleaned) return fallback
  const explicit = extractExplicitName(cleaned)
  // Round 10: a workflow-derived/generic explicit name ("By This
  // Workflow Agent") is not a proper name — derive from the prompt's
  // content words instead (workflow/automation are stopwords there).
  if (explicit && !isGenericAgentName(explicit)) return explicit.slice(0, 80)
  const derived = deriveName(cleaned)
  // deriveName's own default ('Helper Agent') means the prompt carried no
  // usable words at all — honour the caller's fallback instead of
  // inventing a name (emoji-only / punctuation-only prompts).
  if (derived === 'Helper Agent' || isGenericAgentName(derived)) return fallback
  return derived
}

/**
 * First free variant of `base`: `Support Bot`, `Support Bot (2)`, …
 * Given the caller's existing names, so the caller decides where they come
 * from (a Mongo query on the server, a fetched list in the browser).
 */
export function nextAvailableAgentName(base: string, taken: readonly string[]): string {
  const occupied = new Set(taken.map((name) => normalizeAgentName(name)))
  const clean = cleanAgentName(base) || 'New Agent'

  if (!occupied.has(normalizeAgentName(clean))) return clean

  for (let n = 2; n <= 500; n++) {
    const candidate = `${clean} (${n})`
    if (!occupied.has(normalizeAgentName(candidate))) return candidate
  }

  // Pathological case: hundreds of copies. Still unique, still readable.
  return `${clean} (${Date.now()})`
}
