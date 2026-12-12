/**
 * Agent greeting (support workflow, Lane A).
 *
 * Pure functions — no DB, no keys — so they are unit-testable in
 * isolation. The greeting is the agent's own opening line (his Node 2
 * text), stored as its own field on the agent (`agent.greeting`) and
 * derived when absent:
 *
 *   1. `agent.greeting` when set.
 *   2. Otherwise the persona line in `agent.systemPrompt`:
 *      `introduce yourself with this greeting: "..."` (the line the
 *      agent-identity persona derivation writes — see
 *      src/lib/workflow/persona.ts `derivePersona`).
 *   3. Otherwise a default intro built from the agent's name.
 *
 * The server derives + stores it on POST/PATCH when absent but a
 * systemPrompt is present; reads backfill it on the fly for agents
 * saved before the field existed.
 *
 * Fields are `unknown` on purpose: callers pass raw Mongo documents
 * (WithId<Document>) as well as typed Agents, and the helpers only
 * read strings.
 */

export type GreetingAgentLike = {
  name?: unknown
  greeting?: unknown
  systemPrompt?: unknown
}

/** The persona line that carries the greeting inside a systemPrompt. */
export const GREETING_LINE_PATTERN =
  /introduce yourself with this greeting:\s*"([^"]+)"/i

/** Extract the greeting quoted in a persona systemPrompt, or null. */
export function extractGreetingFromSystemPrompt(systemPrompt: unknown): string | null {
  if (typeof systemPrompt !== 'string' || !systemPrompt) return null
  const match = GREETING_LINE_PATTERN.exec(systemPrompt)
  const greeting = match?.[1]?.trim()
  return greeting ? greeting : null
}

/** Default first-message intro, from the agent's name only. */
export function defaultGreeting(name: unknown): string {
  const clean = typeof name === 'string' && name.trim() ? name.trim() : 'Agent'
  return `Hello! I'm ${clean}. How can I help you today?`
}

/**
 * The greeting an agent opens with: its stored field, else the greeting
 * quoted in its persona systemPrompt, else the default intro from its
 * name. Never empty. Takes `unknown` so raw Mongo documents
 * (WithId<Document>) and typed Agents both pass without casts.
 */
export function getAgentGreeting(agent: unknown): string {
  const a = (agent ?? {}) as GreetingAgentLike
  if (!agent || typeof agent !== 'object') return defaultGreeting(undefined)
  const stored = typeof a.greeting === 'string' ? a.greeting.trim() : ''
  if (stored) return stored
  return (
    extractGreetingFromSystemPrompt(a.systemPrompt) ??
    defaultGreeting(a.name)
  )
}
