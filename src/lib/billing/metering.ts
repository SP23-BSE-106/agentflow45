/**
 * Usage metering (AF-020).
 *
 * Every metered action writes one row to `usage_records`:
 * `{ userId, teamId?, kind, amount, month, createdAt }`. `month` is the
 * UTC calendar month (`YYYY-MM`) the event belongs to, so monthly usage
 * is a plain-equality count — no aggregation pipeline, which keeps the
 * queries working against the phase-3 fake DB as well as real Mongo.
 *
 * Kinds: 'run' (one workflow run started), 'agent_create' (one agent
 * created), 'seat_add' (one team seat added), 'kb_document' (one
 * knowledge-base document added). Stock limits (agents, seats, KB
 * documents) are judged from live counts, not from these rows — the
 * rows are the audit trail and the monthly flow source for runs.
 */
import type { Db } from 'mongodb'
import { ObjectId } from 'mongodb'

export const USAGE_COLLECTION = 'usage_records'

export type UsageKind = 'run' | 'agent_create' | 'seat_add' | 'kb_document'

export type UsageRecord = {
  _id?: ObjectId
  userId: string
  teamId?: string | null
  kind: UsageKind
  amount: number
  /** UTC calendar month, 'YYYY-MM'. */
  month: string
  createdAt: Date
}

/** UTC calendar month key for a date. Pinned-month tests pin this. */
export function monthKey(date: Date = new Date()): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

export async function recordUsage(
  db: Db,
  event: { userId: string; teamId?: string | null; kind: UsageKind; amount?: number; at?: Date },
): Promise<ObjectId> {
  const at = event.at ?? new Date()
  const amount = event.amount ?? 1
  if (!event.userId) throw new Error('recordUsage needs a userId.')
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('recordUsage needs a positive amount.')
  const result = await db.collection<UsageRecord>(USAGE_COLLECTION).insertOne({
    _id: new ObjectId(),
    userId: event.userId,
    teamId: event.teamId ?? null,
    kind: event.kind,
    amount,
    month: monthKey(at),
    createdAt: at,
  })
  return result.insertedId
}

export type MonthlyUsage = {
  month: string
  runs: number
  agentCreates: number
  seatAdds: number
  kbDocuments: number
}

/**
 * Monthly flow totals for a user (or one team when teamId is given).
 * `month` defaults to the current UTC month. Counts are per kind, so a
 * run never inflates the agent count and vice versa. Team-scoped rows
 * belong to the team: a personal query counts only rows with no team
 * (teamId null), a team query counts only that team's rows.
 */
export async function getMonthlyUsage(
  db: Db,
  scope: { userId: string; teamId?: string | null; month?: string },
): Promise<MonthlyUsage> {
  const month = scope.month ?? monthKey()
  const base: Record<string, unknown> = {
    userId: scope.userId,
    month,
    teamId: scope.teamId ?? null,
  }
  const collection = db.collection<UsageRecord>(USAGE_COLLECTION)
  const [runs, agentCreates, seatAdds, kbDocuments] = await Promise.all([
    collection.countDocuments({ ...base, kind: 'run' }),
    collection.countDocuments({ ...base, kind: 'agent_create' }),
    collection.countDocuments({ ...base, kind: 'seat_add' }),
    collection.countDocuments({ ...base, kind: 'kb_document' }),
  ])
  return { month, runs, agentCreates, seatAdds, kbDocuments }
}

/** Live agent count for the stock limit (agents collection, owner-scoped). */
export async function countAgents(db: Db, userId: string): Promise<number> {
  return db.collection('agents').countDocuments({ userId })
}

/** Live KB-document count for the stock limit (rag_documents, owner-scoped). */
export async function countKbDocuments(db: Db, userId: string): Promise<number> {
  return db.collection('rag_documents').countDocuments({ userId })
}

/**
 * Live team-seat count (AF-015 model). Membership lives in the
 * `team_memberships` collection — one row per (team, user), the owner
 * holding a row with role 'owner' — so the seat count is the row count
 * for the team. `teamId` is stored as a string on those rows. Until a
 * team exists the count is 0.
 */
export async function countTeamSeats(db: Db, teamId: string): Promise<number> {
  if (!ObjectId.isValid(teamId)) return 0
  return db.collection('team_memberships').countDocuments({ teamId })
}
