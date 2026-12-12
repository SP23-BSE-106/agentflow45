/**
 * Scoped agent memory — store (AF-016).
 *
 * Every function takes `userId` first and scopes every query by it.
 * Adding memory also verifies the agent row exists and belongs to the
 * caller (`agents` collection, `_id` + `userId`) — memory for someone
 * else's agent, or for an agent that does not exist, is a 404, never a
 * silent write under a foreign id. Reads and deletes are scoped the same
 * way, so listing or deleting can never touch another user's entries.
 *
 * Expiry is lazy: `listMemory` / `getMemory` filter `expiresAt > now`
 * at read time, so an expired entry is never returned even before any
 * sweep runs. `sweepExpiredMemory` is the physical cleanup (call it on
 * a schedule, or from the manual sweep endpoint).
 */

import { ObjectId } from 'mongodb'
import { getDb } from '@/lib/mongo/mongo'
import {
  MEMORY_COLLECTION,
  MAX_MEMORY_TEXT_CHARS,
  MEMORY_KINDS,
  normalizeRetentionDays,
  type MemoryEntry,
  type MemoryKind,
} from './types'
import { isValidObjectIdString } from '@/lib/mongo/objectId'

export { MEMORY_COLLECTION }

/** An error that already knows its HTTP status (handlers pass it through). */
export class MemoryError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function asEntry(row: Record<string, unknown>): MemoryEntry {
  return {
    _id: row._id,
    userId: String(row.userId ?? ''),
    agentId: String(row.agentId ?? ''),
    ...(typeof row.teamId === 'string' && row.teamId ? { teamId: row.teamId } : {}),
    scope: row.scope === 'team' ? 'team' : 'agent',
    kind: (MEMORY_KINDS as readonly string[]).includes(String(row.kind)) ? (row.kind as MemoryKind) : 'note',
    text: String(row.text ?? ''),
    retentionDays: typeof row.retentionDays === 'number' ? row.retentionDays : 30,
    expiresAt: row.expiresAt instanceof Date ? row.expiresAt : new Date(String(row.expiresAt ?? '')),
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(String(row.createdAt ?? '')),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : new Date(String(row.updatedAt ?? '')),
  }
}

/** The agent must exist and belong to the caller, or the memory has no owner. */
async function assertOwnAgent(userId: string, agentId: string): Promise<void> {
  if (!isValidObjectIdString(agentId)) throw new MemoryError(404, 'Agent not found.')
  const db = await getDb()
  const agent = await db
    .collection('agents')
    .findOne({ _id: new ObjectId(agentId), userId })
  if (!agent) throw new MemoryError(404, 'Agent not found.')
}

export async function addMemory(
  userId: string,
  input: { agentId: unknown; teamId?: unknown; kind?: unknown; text: unknown; retentionDays?: unknown },
): Promise<MemoryEntry> {
  const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : ''
  if (!agentId) throw new MemoryError(400, 'An agentId is required.')
  const teamId = typeof input.teamId === 'string' && input.teamId.trim() ? input.teamId.trim() : undefined
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (!text) throw new MemoryError(400, 'Memory text is required.')
  if (text.length > MAX_MEMORY_TEXT_CHARS) {
    throw new MemoryError(400, `Memory text is too long (maximum ${MAX_MEMORY_TEXT_CHARS} characters).`)
  }
  const kind: MemoryKind =
    typeof input.kind === 'string' && (MEMORY_KINDS as readonly string[]).includes(input.kind)
      ? (input.kind as MemoryKind)
      : 'note'
  const retentionDays = normalizeRetentionDays(input.retentionDays)
  if (retentionDays === -1) {
    throw new MemoryError(400, 'retentionDays must be a whole number of days between 1 and 365.')
  }
  await assertOwnAgent(userId, agentId)
  const now = new Date()
  const row = {
    userId,
    agentId,
    ...(teamId ? { teamId, scope: 'team' as const } : { scope: 'agent' as const }),
    kind,
    text,
    retentionDays,
    expiresAt: new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000),
    createdAt: now,
    updatedAt: now,
  }
  const db = await getDb()
  const { insertedId } = await db.collection(MEMORY_COLLECTION).insertOne(row as never)
  return asEntry({ ...row, _id: insertedId })
}

/**
 * List an agent's memory, oldest first (chronological — the order a
 * prompt wants it). Expired entries are excluded at read time (lazy
 * expiry). With `teamId`, only that team's entries; without it, only
 * the agent's own (non-team) entries.
 */
export async function listMemory(
  userId: string,
  options: { agentId: string; teamId?: string; limit?: number },
): Promise<MemoryEntry[]> {
  const agentId = String(options.agentId ?? '').trim()
  if (!agentId) throw new MemoryError(400, 'An agentId is required.')
  const limit = Math.max(1, Math.min(Math.round(Number(options.limit) || 20), 100))
  const db = await getDb()
  const filter: Record<string, unknown> = {
    userId,
    agentId,
    expiresAt: { $gt: new Date() },
  }
  if (options.teamId) {
    filter.scope = 'team'
    filter.teamId = options.teamId
  } else {
    filter.scope = 'agent'
  }
  const rows = (await db
    .collection(MEMORY_COLLECTION)
    .find(filter)
    .sort({ createdAt: 1 })
    .limit(limit)
    .toArray()) as unknown as Array<Record<string, unknown>>
  return rows.map(asEntry)
}

/** The read path an agent run uses: its own unexpired memory, oldest first. */
export const getMemoryForAgent = listMemory

export async function getMemory(userId: string, entryId: string): Promise<MemoryEntry | null> {
  if (!isValidObjectIdString(entryId)) return null
  const db = await getDb()
  const row = (await db
    .collection(MEMORY_COLLECTION)
    .findOne({ _id: new ObjectId(entryId), userId })) as unknown as Record<string, unknown> | null
  if (!row) return null
  const entry = asEntry(row)
  // Lazy expiry: an expired entry reads as missing, even before a sweep.
  if (entry.expiresAt.getTime() <= Date.now()) return null
  return entry
}

export async function deleteMemory(userId: string, entryId: string): Promise<boolean> {
  if (!isValidObjectIdString(entryId)) return false
  const db = await getDb()
  const result = await db
    .collection(MEMORY_COLLECTION)
    .deleteOne({ _id: new ObjectId(entryId), userId })
  return (result.deletedCount ?? 0) > 0
}

/**
 * Delete all memory for one agent (and, when teamId is given, only that
 * team's entries). Scoped by userId + agentId, so another agent's
 * memory — or another user's — is never touched.
 */
export async function deleteAgentMemory(
  userId: string,
  options: { agentId: string; teamId?: string },
): Promise<number> {
  const agentId = String(options.agentId ?? '').trim()
  if (!agentId) throw new MemoryError(400, 'An agentId is required.')
  const db = await getDb()
  const filter: Record<string, unknown> = { userId, agentId }
  if (options.teamId) {
    filter.scope = 'team'
    filter.teamId = options.teamId
  }
  const result = await db.collection(MEMORY_COLLECTION).deleteMany(filter)
  return result.deletedCount ?? 0
}

/** Physically delete expired entries. Without userId, sweeps every user (scheduled job only). */
export async function sweepExpiredMemory(userId?: string): Promise<number> {
  const db = await getDb()
  const filter: Record<string, unknown> = { expiresAt: { $lt: new Date() } }
  if (userId) filter.userId = userId
  const result = await db.collection(MEMORY_COLLECTION).deleteMany(filter)
  return result.deletedCount ?? 0
}
