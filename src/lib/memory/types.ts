/**
 * Scoped agent memory — types (AF-016).
 *
 * Nothing like this existed: the run-scoped `shared_contexts` blackboard
 * is per-run, and `agent_messages` is the team message bus, also
 * per-run. Agent memory is DURABLE and scoped per agent — what an agent
 * remembers across runs — and per team when `teamId` is set (team runs
 * carry a teamId; there is no teams collection, so the id is taken as
 * given and scoping is by the string itself).
 *
 * Retention is per entry: `retentionDays` (default 30, 1..365) sets
 * `expiresAt` at write time. Reads never return an expired entry (lazy
 * expiry); `sweepExpiredMemory` physically deletes expired rows.
 */

export const MEMORY_COLLECTION = 'agent_memory'

/** Default retention for a memory entry, in days. */
export const DEFAULT_MEMORY_RETENTION_DAYS = 30
/** Longest retention a caller can ask for, in days. */
export const MAX_MEMORY_RETENTION_DAYS = 365
/** Longest memory text accepted. */
export const MAX_MEMORY_TEXT_CHARS = 4000

export type MemoryScope = 'agent' | 'team'

export type MemoryKind = 'fact' | 'preference' | 'summary' | 'note'

export const MEMORY_KINDS: readonly MemoryKind[] = ['fact', 'preference', 'summary', 'note']

export type MemoryEntry = {
  _id: unknown
  userId: string
  agentId: string
  /** Set only for team-scoped entries; the team run's teamId string. */
  teamId?: string
  scope: MemoryScope
  kind: MemoryKind
  text: string
  retentionDays: number
  expiresAt: Date
  createdAt: Date
  updatedAt: Date
}

export function normalizeRetentionDays(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_MEMORY_RETENTION_DAYS
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1 || n > MAX_MEMORY_RETENTION_DAYS) return -1
  return n
}
