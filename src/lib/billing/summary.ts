/**
 * Billing summary (AF-020) — assembles plan + limits + usage for one
 * caller. Pure DB reads, no HTTP, so the phase-3 cases test it through
 * the API route and the logic stays in one place.
 */
import type { Db } from 'mongodb'
import { ObjectId } from 'mongodb'
import { effectiveSubscriptionStatus, type SubscriptionLike } from '@/lib/payments'
import { planForUser, getPlanLimits, type PlanId } from './plans'
import { subscriptionNotice, usageSummary, type UsageSummary } from './entitlements'
import { countAgents, countKbDocuments, getMonthlyUsage, monthKey } from './metering'

export type BillingSummary = {
  plan: PlanId
  limits: ReturnType<typeof getPlanLimits>
  usage: UsageSummary
  month: string
  subscription: {
    plan: string | null
    status: string | null
    endsAt: string | null
    notice: string | null
  }
}

export async function getBillingSummary(
  db: Db,
  scope: { userId: string; now?: Date },
): Promise<BillingSummary | null> {
  const now = scope.now ?? new Date()
  const user = await db
    .collection<SubscriptionLike & { _id: ObjectId }>('users')
    .findOne({ _id: new ObjectId(scope.userId) })
  if (!user) return null
  const plan = planForUser(user, now)
  const month = monthKey(now)
  const monthly = await getMonthlyUsage(db, { userId: scope.userId, month })
  const [agents, kbDocuments] = await Promise.all([
    countAgents(db, scope.userId),
    countKbDocuments(db, scope.userId),
  ])
  const endsAt = user.subscriptionEndsAt ? new Date(user.subscriptionEndsAt) : null
  return {
    plan,
    limits: getPlanLimits(plan),
    usage: usageSummary(plan, {
      runsUsed: monthly.runs,
      agents,
      kbDocuments,
    }),
    month,
    subscription: {
      plan: user.subscriptionPlan ?? null,
      // Effective status, never the raw stored one: a Pro record whose
      // paid term has passed reports `expired`, not `active`.
      status: effectiveSubscriptionStatus(user, now),
      endsAt: endsAt && !Number.isNaN(endsAt.getTime()) ? endsAt.toISOString() : null,
      notice: subscriptionNotice(user, now),
    },
  }
}
