/**
 * Plans + entitlements (AF-020).
 *
 * Two plans. Free is the trial tier: a user with no live Pro term is on
 * Free, and the 90-day trial is a time-box on Free, not a third plan
 * (see `hasActiveAccess` in src/lib/payments.ts — the trial gate stays
 * the authority on whether a lapsed user may create agents at all).
 * Pro is the paid tier ($19 for 30 days per one-time purchase,
 * PRO_PRICE_CENTS in payments.ts).
 *
 * The numbers below are explicit product limits, enforced server-side
 * through `checkEntitlement` (entitlements.ts). They are NEW: before
 * AF-020 the product had only the binary trial/Pro access gate, no
 * numeric limits. Two consequences worth knowing:
 * - The Free agent cap (10) tightens the BillingSection copy ("Create
 *   unlimited AI agents"). The cap must not be wired into agent
 *   creation until Zohaib confirms the number and the copy is updated
 *   (see REPORT.md, open product decision).
 * - A user over a limit gets a plain-words refusal from
 *   `checkEntitlement`, never a silent downgrade or a crash.
 */
import { isProActive, type SubscriptionLike } from '@/lib/payments'

export type PlanId = 'free' | 'pro'

export type PlanLimits = {
  /** Workflow runs started in a calendar month (UTC). */
  runsPerMonth: number
  /** Agents the user may own at once. */
  agents: number
  /** Seats in a team the user owns (1 = just the owner). */
  teamSeats: number
  /** Knowledge-base documents (rag_documents) the user may own at once. */
  kbDocuments: number
}

export type Plan = {
  id: PlanId
  name: string
  priceCentsPerMonth: number
  limits: PlanLimits
}

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: 'free',
    name: 'Free',
    priceCentsPerMonth: 0,
    limits: { runsPerMonth: 100, agents: 10, teamSeats: 1, kbDocuments: 25 },
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceCentsPerMonth: 1900,
    limits: { runsPerMonth: 5000, agents: 100, teamSeats: 10, kbDocuments: 500 },
  },
}

export function getPlanLimits(plan: PlanId): PlanLimits {
  return PLANS[plan].limits
}

/**
 * The plan a user row is on: Pro while the paid term is live, Free
 * otherwise (including during the trial — the trial is Free with time
 * left, judged by `hasActiveAccess`, not by a plan name).
 */
export function planForUser(user: SubscriptionLike, now: Date = new Date()): PlanId {
  return isProActive(user, now) ? 'pro' : 'free'
}
