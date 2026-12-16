/**
 * Billing summary (AF-020) — assembles plan + limits + usage for one
 * caller. Pure DB reads, no HTTP, so the phase-3 cases test it through
 * the API route and the logic stays in one place.
 */
import type { Db } from 'mongodb'
import { ObjectId } from 'mongodb'
import type { SubscriptionLike } from '@/lib/payments'
import { planForUser, getPlanLimits, type PlanId } from './plans'
import { subscriptionNotice, usageSummary, type UsageSummary } from './entitlements'
import { countAgents, countKbDocuments, countTeamSeats, getMonthlyUsage, monthKey } from './metering'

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
  teamId: string | null
}

export async function getBillingSummary(
  db: Db,
  scope: { userId: string; teamId?: string | null; now?: Date },
): Promise<BillingSummary | null> {
  const now = scope.now ?? new Date()
  const user = await db
    .collection<SubscriptionLike & { _id: ObjectId }>('users')
    .findOne({ _id: new ObjectId(scope.userId) })
  if (!user) return null
  const plan = planForUser(user, now)
  const month = monthKey(now)
  const teamId = scope.teamId ?? null
  const monthly = await getMonthlyUsage(db, { userId: scope.userId, teamId, month })
  const [agents, kbDocuments, teamSeats] = await Promise.all([
    countAgents(db, scope.userId),
    countKbDocuments(db, scope.userId),
    // Team scope counts the team's members (owner included). Personal
    // scope has no team, so no team seats are used.
    teamId ? countTeamSeats(db, teamId) : Promise.resolve(0),
  ])
  const endsAt = user.subscriptionEndsAt ? new Date(user.subscriptionEndsAt) : null
  return {
    plan,
    limits: getPlanLimits(plan),
    usage: usageSummary(plan, {
      runsUsed: monthly.runs,
      agents,
      teamSeats,
      kbDocuments,
    }),
    month,
    subscription: {
      plan: user.subscriptionPlan ?? null,
      status: user.subscriptionStatus ?? null,
      endsAt: endsAt && !Number.isNaN(endsAt.getTime()) ? endsAt.toISOString() : null,
      notice: subscriptionNotice(user, now),
    },
    teamId,
  }
}
