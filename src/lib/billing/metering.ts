/**
 * Usage metering (AF-020).
 *
 * Every metered action writes one row to `usage_records`:
 * `{ userId, kind, amount, month, createdAt }`. `month` is the
 * UTC calendar month (`YYYY-MM`) the event belongs to, so monthly usage
 * is a plain-equality count — no aggregation pipeline, which keeps the
 * queries working against the phase-3 fake DB as well as real Mongo.
 *
 * Kinds: 'run' (one workflow run started), 'agent_create' (one agent
 * created), 'kb_document' (one knowledge-base document added). Stock
 * limits (agents, KB documents) are judged from live counts, not from
 * these rows — the rows are the audit trail and the monthly flow
 * source for runs. Historical rows may carry a legacy teamId field;
 * monthly totals count every row for the user regardless.
 */
import type { Db } from 'mongodb'
import { ObjectId } from 'mongodb'

export const USAGE_COLLECTION = 'usage_records'

export type UsageKind = 'run' | 'agent_create' | 'kb_document'

export type UsageRecord = {
  _id?: ObjectId
  userId: string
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
  event: { userId: string; kind: UsageKind; amount?: number; at?: Date },
): Promise<ObjectId> {
  const at = event.at ?? new Date()
  const amount = event.amount ?? 1
  if (!event.userId) throw new Error('recordUsage needs a userId.')
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('recordUsage needs a positive amount.')
  const result = await db.collection<UsageRecord>(USAGE_COLLECTION).insertOne({
    _id: new ObjectId(),
    userId: event.userId,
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
  kbDocuments: number
}

/**
 * Monthly flow totals for a user. `month` defaults to the current UTC
 * month. Counts are per kind, so a run never inflates the agent count
 * and vice versa.
 */
export async function getMonthlyUsage(
  db: Db,
  scope: { userId: string; month?: string },
): Promise<MonthlyUsage> {
  const month = scope.month ?? monthKey()
  const base: Record<string, unknown> = {
    userId: scope.userId,
    month,
  }
  const collection = db.collection<UsageRecord>(USAGE_COLLECTION)
  // Sum the recorded amounts, not just the rows: a record with amount 3
  // is three units of usage. (Every current caller records 1, but the
  // amount field must mean what it says.)
  const sumKind = async (kind: UsageKind): Promise<number> => {
    const rows = await collection.find({ ...base, kind }).toArray()
    return rows.reduce(
      (total, row) => total + (Number.isFinite(row.amount) && row.amount > 0 ? row.amount : 0),
      0,
    )
  }
  const [runs, agentCreates, kbDocuments] = await Promise.all([
    sumKind('run'),
    sumKind('agent_create'),
    sumKind('kb_document'),
  ])
  return { month, runs, agentCreates, kbDocuments }
}

/** Live agent count for the stock limit (agents collection, owner-scoped). */
export async function countAgents(db: Db, userId: string): Promise<number> {
  return db.collection('agents').countDocuments({ userId })
}

/**
 * Live KB-document count for the stock limit (rag_documents,
 * owner-scoped). Knowledge-base edits insert a NEW version row per
 * edit (same documentKey), so a raw row count inflates the cap —
 * editing one document 25 times would fill a Free user's quota
 * (merge round). Count distinct documents: version rows collapse by
 * documentKey; plain uploads (no documentKey) count once each.
 */
export async function countKbDocuments(db: Db, userId: string): Promise<number> {
  const rows = await db
    .collection('rag_documents')
    .find({ userId }, { projection: { documentKey: 1 } })
    .toArray()
  const seen = new Set<string>()
  for (const row of rows as Array<{ _id?: unknown; documentKey?: unknown }>) {
    seen.add(
      typeof row.documentKey === 'string' && row.documentKey
        ? `kb:${row.documentKey}`
        : `doc:${String(row._id)}`,
    )
  }
  return seen.size
}

