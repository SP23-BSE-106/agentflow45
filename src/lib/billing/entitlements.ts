/**
 * Entitlement checks (AF-020) — pure functions, no I/O.
 *
 * Every gated action asks `checkEntitlement` with the caller's plan and
 * the current count, and refuses with the returned plain-words reason
 * when `allowed` is false. The check itself never touches the DB: the
 * caller supplies the count (metering.ts provides the counters), so the
 * logic is unit-testable and the same function guards the API route,
 * the agent-creation handler, the execute route and the team-seat route.
 *
 * Kinds: 'run' counts against the monthly flow limit; 'agent',
 * 'seat' and 'kb_document' count against live stock limits.
 */
import { getPlanLimits, type PlanId } from './plans'

export type EntitlementKind = 'run' | 'agent' | 'seat' | 'kb_document'

export type EntitlementDecision = {
  allowed: boolean
  /** Plain-words refusal, present exactly when allowed is false. */
  reason?: string
  limit: number
  current: number
}

const KIND_LABEL: Record<EntitlementKind, string> = {
  run: 'runs',
  agent: 'agents',
  seat: 'team seats',
  kb_document: 'knowledge-base documents',
}

const PLAN_NAME: Record<PlanId, string> = { free: 'Free', pro: 'Pro' }

export function limitFor(plan: PlanId, kind: EntitlementKind): number {
  const limits = getPlanLimits(plan)
  switch (kind) {
    case 'run':
      return limits.runsPerMonth
    case 'agent':
      return limits.agents
    case 'seat':
      return limits.teamSeats
    case 'kb_document':
      return limits.kbDocuments
  }
}

export function checkEntitlement(
  plan: PlanId,
  kind: EntitlementKind,
  current: number,
): EntitlementDecision {
  const limit = limitFor(plan, kind)
  const safeCurrent = Math.max(0, Math.floor(current))
  if (safeCurrent < limit) return { allowed: true, limit, current: safeCurrent }
  const label = KIND_LABEL[kind]
  const planName = PLAN_NAME[plan]
  const upgrade =
    plan === 'free'
      ? ' Upgrade to Pro to raise the limit.'
      : ' You are on Pro, the highest plan — contact support if you need more.'
  return {
    allowed: false,
    limit,
    current: safeCurrent,
    reason: `You've used ${safeCurrent} of ${limit} ${label} on the ${planName} plan (${label === 'runs' ? 'this month' : 'at the moment'}).${upgrade}`,
  }
}

export type UsageFigure = { used: number; limit: number }

export type UsageSummary = {
  plan: PlanId
  runs: UsageFigure
  agents: UsageFigure
  teamSeats: UsageFigure
  kbDocuments: UsageFigure
}

/** The usage-vs-limits table the billing page renders. */
export function usageSummary(
  plan: PlanId,
  counts: { runsUsed: number; agents: number; teamSeats: number; kbDocuments: number },
): UsageSummary {
  const limits = getPlanLimits(plan)
  return {
    plan,
    runs: { used: Math.max(0, counts.runsUsed), limit: limits.runsPerMonth },
    agents: { used: Math.max(0, counts.agents), limit: limits.agents },
    teamSeats: { used: Math.max(0, counts.teamSeats), limit: limits.teamSeats },
    kbDocuments: { used: Math.max(0, counts.kbDocuments), limit: limits.kbDocuments },
  }
}

/**
 * The plain-words notice the billing page shows about the subscription
 * state. `past_due` / `unpaid` / `incomplete*` mean the last payment
 * failed: Pro is paused (the isProActive gate denies while past_due)
 * and features stay as they are until the payment succeeds — nothing is
 * silently downgraded. `canceled` with a future endsAt means Pro runs
 * until that date and then reverts to Free.
 */
export function subscriptionNotice(
  user: {
    subscriptionStatus?: string | null
    subscriptionPlan?: string | null
    subscriptionEndsAt?: Date | string | null
  },
  now: Date = new Date(),
): string | null {
  const status = user.subscriptionStatus ?? null
  if (status === 'past_due' || status === 'unpaid' || status === 'incomplete' || status === 'incomplete_expired') {
    return 'Your last payment failed, so Pro is paused until the payment succeeds. Update your payment method to restore Pro — nothing has been deleted.'
  }
  if (status === 'canceled' && user.subscriptionPlan === 'pro') {
    const endsAt = user.subscriptionEndsAt ? new Date(user.subscriptionEndsAt) : null
    if (endsAt && !Number.isNaN(endsAt.getTime()) && endsAt.getTime() > now.getTime()) {
      return `Your Pro plan ends on ${endsAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}. You'll move to the Free plan after that.`
    }
    return 'Your Pro plan has ended. You are on the Free plan now.'
  }
  return null
}
