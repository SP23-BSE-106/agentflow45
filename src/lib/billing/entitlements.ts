/**
 * Entitlement checks (AF-020) — pure functions, no I/O.
 *
 * Every gated action asks `checkEntitlement` with the caller's plan and
 * the current count, and refuses with the returned plain-words reason
 * when `allowed` is false. The check itself never touches the DB: the
 * caller supplies the count (metering.ts provides the counters), so the
 * logic is unit-testable and the same function guards the API route,
 * the agent-creation handler and the execute route.
 *
 * Kinds: 'run' counts against the monthly flow limit; 'agent' and
 * 'kb_document' count against live stock limits.
 */
import { getPlanLimits, type PlanId } from './plans'

export type EntitlementKind = 'run' | 'agent' | 'kb_document'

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
  // A non-finite count is a metering failure, not zero usage: refuse
  // plainly instead of printing NaN or silently allowing past the cap.
  if (!Number.isFinite(current)) {
    return {
      allowed: false,
      limit,
      current: limit,
      reason: `We could not check your ${KIND_LABEL[kind]} usage just now, so this was not started. Please try again.`,
    }
  }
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
  kbDocuments: UsageFigure
}

/** The usage-vs-limits table the billing page renders. */
export function usageSummary(
  plan: PlanId,
  counts: { runsUsed: number; agents: number; kbDocuments: number },
): UsageSummary {
  const limits = getPlanLimits(plan)
  const used = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0)
  return {
    plan,
    runs: { used: used(counts.runsUsed), limit: limits.runsPerMonth },
    agents: { used: used(counts.agents), limit: limits.agents },
    kbDocuments: { used: used(counts.kbDocuments), limit: limits.kbDocuments },
  }
}

/**
 * The plain-words notice the billing page shows about the subscription
 * state. The copy states exactly what the gates do:
 * - `past_due` / `unpaid` / `incomplete*` on a Pro record: the last
 *   payment failed, Pro is paused, Free limits apply (planForUser reads
 *   the user as Free) and agent creation is paused (hasActiveAccess
 *   denies a past-due Pro record). Nothing is deleted.
 * - `canceled` with a future endsAt: Pro runs until that date.
 * - Pro whose paid term has passed, or a trial whose window has passed:
 *   ended, on Free now. A non-Pro row never gets a Pro notice.
 */
export function subscriptionNotice(
  user: {
    subscriptionStatus?: string | null
    subscriptionPlan?: string | null
    subscriptionEndsAt?: Date | string | null
    trialEndsAt?: Date | string | null
    createdAt?: Date | string | null
  },
  now: Date = new Date(),
): string | null {
  const status = user.subscriptionStatus ?? null
  const formatDate = (d: Date) =>
    d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
  if (user.subscriptionPlan === 'pro') {
    if (status === 'disputed') {
      return 'Your bank disputed the payment for Pro, so Pro is paused and Free limits apply while the dispute is open. If the dispute is decided in our favour, your Pro term is restored as it was. Nothing has been deleted.'
    }
    if (status === 'past_due' || status === 'unpaid' || status === 'incomplete' || status === 'incomplete_expired') {
      return 'Your last payment failed, so Pro is paused and Free limits apply until the payment succeeds. Creating new agents is paused too. Update your payment method to restore Pro — nothing has been deleted.'
    }
    const endsAt = user.subscriptionEndsAt ? new Date(user.subscriptionEndsAt) : null
    const endsValid = endsAt && !Number.isNaN(endsAt.getTime()) ? endsAt : null
    if (status === 'canceled') {
      if (endsValid && endsValid.getTime() > now.getTime()) {
        return `Your Pro plan ends on ${formatDate(endsValid)}. You'll move to the Free plan after that.`
      }
      return 'Your Pro plan has ended. You are on the Free plan now.'
    }
    if (status === 'active' && endsValid && endsValid.getTime() <= now.getTime()) {
      return `Your Pro plan ended on ${formatDate(endsValid)}. You are on the Free plan now.`
    }
    return null
  }
  // Free / trial record whose trial window has passed.
  const trialEndsRaw = user.trialEndsAt ?? null
  const createdRaw = user.createdAt ?? null
  const trialEnds = trialEndsRaw
    ? new Date(trialEndsRaw)
    : createdRaw
      ? new Date(new Date(createdRaw).getTime() + 90 * 24 * 60 * 60 * 1000)
      : null
  if (trialEnds && !Number.isNaN(trialEnds.getTime()) && trialEnds.getTime() <= now.getTime()) {
    return 'Your free trial has ended. You are on the Free plan now — upgrade to Pro to create agents again.'
  }
  return null
}
