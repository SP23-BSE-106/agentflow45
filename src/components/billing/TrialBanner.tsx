"use client"

import * as React from "react"
import Link from "next/link"
import { Clock, Zap, ArrowRight } from "lucide-react"

interface UserSubscriptionProfile {
  createdAt?: string
  trialEndsAt?: string
  subscriptionStatus?: string
  subscriptionPlan?: string
  subscriptionEndsAt?: string
}

const DAY_MS = 24 * 60 * 60 * 1000

export function TrialBanner() {
  const [profile, setProfile] = React.useState<UserSubscriptionProfile | null>(null)

  // The clock lives in state (refreshed once a minute) so the render
  // below never calls Date.now() — a render must be pure. All hooks sit
  // above the early returns; hooks after a return break the rules of hooks.
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  React.useEffect(() => {
    const fetchProfile = async () => {
      try {
        const res = await fetch("/api/auth/profile")
        if (res.ok) {
          const data = await res.json()
          setProfile(data.user || null)
        }
      } catch (err) {
        console.error("Failed to fetch user profile for trial banner", err)
      }
    }
    fetchProfile()
  }, [])

  if (!profile) return null

  // Live Pro (active, or canceled but still paid up through its period
  // end): no banner while the paid term is live. The plan and the end
  // date must both back the status — a stored `active` alone is not Pro.
  const endsAtMs = profile.subscriptionEndsAt
    ? new Date(profile.subscriptionEndsAt).getTime()
    : null
  const isPro =
    profile.subscriptionPlan === "pro" &&
    (profile.subscriptionStatus === "active" || profile.subscriptionStatus === "canceled") &&
    endsAtMs !== null &&
    endsAtMs > now
  if (isPro) return null

  const isPastDue =
    profile.subscriptionPlan === "pro" &&
    (profile.subscriptionStatus === "past_due" ||
      profile.subscriptionStatus === "unpaid" ||
      profile.subscriptionStatus === "incomplete" ||
      profile.subscriptionStatus === "incomplete_expired")
  const isDisputed =
    profile.subscriptionPlan === "pro" && profile.subscriptionStatus === "disputed"
  const isExpiredPro = profile.subscriptionPlan === "pro" && !isPastDue && !isDisputed
  const isPending = profile.subscriptionStatus === "pending_approval"

  // Trial window. With no dates at all there is no honest countdown to
  // show, so only the pending/ended states below can render.
  const trialEnds = profile.trialEndsAt
    ? new Date(profile.trialEndsAt).getTime()
    : profile.createdAt
      ? new Date(profile.createdAt).getTime() + 90 * DAY_MS
      : null
  const daysLeft =
    trialEnds !== null ? Math.max(0, Math.ceil((trialEnds - now) / DAY_MS)) : null
  const trialExpired = trialEnds !== null && trialEnds <= now

  let lamp = "lamp-ok"
  let label = "Trial"
  let message: React.ReactNode = null

  if (isDisputed) {
    lamp = "lamp-danger"
    label = "Payment disputed"
    message = (
      <>
        <span className="font-semibold">Pro is paused: </span>
        <span className="text-[var(--muted)]">
          your bank disputed the Pro payment, so Free limits apply while the dispute is open.
        </span>
      </>
    )
  } else if (isPastDue) {
    lamp = "lamp-danger"
    label = "Payment failed"
    message = (
      <>
        <span className="font-semibold">Pro is paused: </span>
        <span className="text-[var(--muted)]">
          your last payment failed, so Free limits apply until it succeeds.
        </span>
      </>
    )
  } else if (isExpiredPro) {
    lamp = "lamp-danger"
    label = "Expired"
    message = (
      <>
        <span className="font-semibold text-[var(--danger)]">Pro plan ended: </span>
        <span className="text-[var(--muted)]">
          you are on the Free plan now. Upgrade to create agents again.
        </span>
      </>
    )
  } else if (trialExpired) {
    lamp = "lamp-danger"
    label = "Expired"
    message = (
      <>
        <span className="font-semibold text-[var(--danger)]">Free trial ended: </span>
        <span className="text-[var(--muted)]">
          Free limits apply, and creating new agents needs Pro.
        </span>
      </>
    )
  } else if (isPending) {
    lamp = "lamp-paused"
    label = "Pending"
    message = (
      <>
        <span className="font-semibold">Payment being checked: </span>
        <span className="text-[var(--muted)]">
          your plan updates once the check finishes.
          {daysLeft !== null
            ? ` Your free trial has ${daysLeft} ${daysLeft === 1 ? "day" : "days"} left in the meantime.`
            : ""}
        </span>
      </>
    )
  } else if (daysLeft !== null) {
    message = (
      <>
        <span className="font-semibold">Free trial: </span>
        <span className="text-[var(--muted)]">
          You have{" "}
          <strong className="text-[var(--text)] font-mono">
            {daysLeft} {daysLeft === 1 ? "day" : "days"} remaining
          </strong>{" "}
          of free access, within the Free limits.
        </span>
      </>
    )
  } else {
    return null
  }

  return (
    <div className="w-full bg-[var(--surface)] border-b border-[var(--border)] px-4 sm:px-6 py-2.5 flex items-center justify-between gap-3 flex-wrap text-xs text-[var(--text)]">
      <div className="flex items-center gap-3 min-w-0">
        <span className="status-line shrink-0">
          <span className={`lamp ${lamp}`} />
          {label}
        </span>
        <div className="min-w-0">{message}</div>
      </div>

      <Link href="/dashboard/payment" className="btn btn-primary shrink-0">
        {isPending ? <Clock className="icon-xs mr-1.5" /> : <Zap className="icon-xs mr-1.5" />}
        <span>{isPending ? "View status" : "Upgrade plan"}</span>
        <ArrowRight className="icon-xs ml-1.5" />
      </Link>
    </div>
  )
}
