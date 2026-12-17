/**
 * Atomic plan-cap claims (Lane B final sweep).
 *
 * The old gate was count-then-insert: parallel creates could each read
 * "9 of 10" and together overshoot the Free agent cap (10) or the
 * document cap (25). A claim instead increments a per-user counter
 * document with a conditional findOneAndUpdate — the increment only
 * lands while the counter is below the limit, so exactly one racer
 * gets the last slot. No transaction needed.
 *
 * Counter: `cap_counters` { _id: "<userId>:<kind>", userId, kind,
 * count, updatedAt }.
 *
 * Seeding/reconcile: the caller passes the live count it just read.
 * A missing counter seeds from that count. If the counter sits above
 * the live count at/over the limit (legacy drift — rows deleted
 * before releases existed), it is reconciled down to the live count
 * with a compare-and-swap on the value read, then the claim retries.
 * If the counter sits below the live count (rows created before
 * claims existed), the live count is the floor for the decision.
 *
 * Release: conditional decrement, floored at zero — a double release
 * can never drive the counter negative and hand out free slots.
 * Callers release when the insert they claimed for fails, and delete
 * paths release the slot the deleted row held.
 */
import type { Db } from 'mongodb'

import { checkEntitlement, limitFor, type EntitlementKind } from './entitlements'
import type { PlanId } from './plans'

export const CAP_COUNTERS_COLLECTION = 'cap_counters'

export type CapClaimResult =
  | { claimed: true; count: number; limit: number }
  | { claimed: false; count: number; limit: number; reason: string }

function counterId(userId: string, kind: EntitlementKind): string {
  return `${userId}:${kind}`
}

/**
 * Claim one slot of `kind` for `userId` under `plan`'s limit.
 * `currentCount` is the caller's live count (countAgents /
 * countKbDocuments), used to seed and reconcile the counter.
 */
export async function claimCapSlot(
  db: Db,
  args: { userId: string; kind: EntitlementKind; plan?: PlanId; limit?: number; currentCount: number },
): Promise<CapClaimResult> {
  const limit = args.limit ?? limitFor(args.plan ?? 'free', args.kind)
  const current = Number.isFinite(args.currentCount)
    ? Math.max(0, Math.floor(args.currentCount))
    : limit
  const col = db.collection(CAP_COUNTERS_COLLECTION)
  const _id = counterId(args.userId, args.kind) as never

  const refuse = (count: number): CapClaimResult => {
    const decision = checkEntitlement(args.plan ?? 'free', args.kind, Math.max(count, limit))
    return {
      claimed: false,
      count,
      limit,
      reason: decision.reason ?? `You've reached the limit of ${limit}.`,
    }
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await col.findOne({ _id })
    if (!existing) {
      if (current >= limit) return refuse(current)
      try {
        await col.insertOne({
          _id,
          userId: args.userId,
          kind: args.kind,
          count: current,
          updatedAt: new Date(),
        } as never)
      } catch (err) {
        if ((err as { code?: number })?.code !== 11000) throw err
        // A concurrent claim seeded first; loop and claim against it.
      }
      continue
    }

    const stored = Number.isFinite(existing.count) ? Math.max(0, Math.floor(existing.count)) : 0
    const effective = Math.max(stored, current)
    if (effective >= limit) {
      const updatedAtMs =
        existing.updatedAt instanceof Date
          ? existing.updatedAt.getTime()
          : typeof existing.updatedAt === 'string'
            ? Date.parse(existing.updatedAt)
            : NaN
      // A counter above the live count can also be an in-flight claim
      // (claimed, not yet inserted) — that counter was touched just
      // now. Legacy drift is old. Only reconcile a stale counter, so
      // a racer's claim is never reconciled away under it.
      const counterIsStale = !Number.isFinite(updatedAtMs) || Date.now() - updatedAtMs > 60_000
      if (stored > current && current < limit && counterIsStale) {
        // Legacy drift: the counter remembers rows that no longer
        // exist and would refuse forever. Reconcile down (CAS on the
        // value read, so a concurrent claim is never clobbered) and
        // retry the claim against the truth.
        const reconciled = await col.findOneAndUpdate(
          { _id, count: stored },
          { $set: { count: current, updatedAt: new Date() } },
          { returnDocument: 'after' },
        )
        if (reconciled) continue
        continue
      }
      return refuse(effective)
    }

    // The atomic claim: increment only while below the limit. When the
    // stored counter is behind the live count, jump it to live+1 in
    // the same conditional update so pre-claim rows stay counted.
    const claimed = await col.findOneAndUpdate(
      { _id, count: stored },
      stored < current
        ? { $set: { count: current + 1, updatedAt: new Date() } }
        : { $inc: { count: 1 }, $set: { updatedAt: new Date() } },
      { returnDocument: 'after' },
    )
    if (claimed) {
      return { claimed: true, count: Number(claimed.count) || effective + 1, limit }
    }
    // Lost the CAS race; re-read and decide again.
  }
  // Contended beyond retries: refuse plainly rather than overshoot.
  return refuse(limit)
}

/**
 * Release one previously claimed slot (insert failed, or the row was
 * deleted). Floored at zero; a missing counter is a no-op.
 */
export async function releaseCapSlot(
  db: Db,
  args: { userId: string; kind: EntitlementKind },
): Promise<void> {
  const col = db.collection(CAP_COUNTERS_COLLECTION)
  await col
    .findOneAndUpdate(
      { _id: counterId(args.userId, args.kind) as never, count: { $gt: 0 } },
      { $inc: { count: -1 }, $set: { updatedAt: new Date() } },
      { returnDocument: 'after' },
    )
    .catch(() => undefined)
}
