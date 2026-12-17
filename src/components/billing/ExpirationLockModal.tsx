"use client"

import * as React from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { Lock, ArrowRight, ShieldAlert } from "lucide-react"
import { PLANS } from "@/lib/billing/plans"

type LockReason = "trial-ended" | "pro-ended" | "payment-failed" | null

/**
 * Locks the dashboard when the account may no longer create agents,
 * judged the same way the server gate (hasActiveAccess) judges it: live
 * Pro (active or canceled-but-paid-up, end date in the future) or a live
 * trial. A stored `active`/`pending_approval` label alone unlocks
 * nothing. The copy names the actual reason — a past-due or ended Pro
 * plan is not a "free trial ended". Billing and payment stay reachable
 * so the user can see their state and pay.
 */
export function ExpirationLockModal() {
  const pathname = usePathname()
  const [reason, setReason] = React.useState<LockReason>(null)

  React.useEffect(() => {
    const checkStatus = async () => {
      try {
        const res = await fetch("/api/auth/profile")
        if (!res.ok) return
        const data = await res.json()
        const profile = data.user
        if (!profile) return

        const now = Date.now()
        const endsAtMs = profile.subscriptionEndsAt
          ? new Date(profile.subscriptionEndsAt).getTime()
          : null
        const isPro =
          profile.subscriptionPlan === "pro" &&
          (profile.subscriptionStatus === "active" ||
            profile.subscriptionStatus === "canceled") &&
          endsAtMs !== null &&
          endsAtMs > now
        if (isPro) {
          setReason(null)
          return
        }

        if (profile.subscriptionPlan === "pro") {
          const failed =
            profile.subscriptionStatus === "past_due" ||
            profile.subscriptionStatus === "unpaid" ||
            profile.subscriptionStatus === "incomplete" ||
            profile.subscriptionStatus === "incomplete_expired" ||
            profile.subscriptionStatus === "disputed"
          setReason(failed ? "payment-failed" : "pro-ended")
          return
        }

        const trialEnds = profile.trialEndsAt
          ? new Date(profile.trialEndsAt).getTime()
          : profile.createdAt
            ? new Date(profile.createdAt).getTime() + 90 * 24 * 60 * 60 * 1000
            : null
        // No dates at all: the server does not lock legacy rows out on
        // missing data, and neither does this modal.
        setReason(trialEnds !== null && now > trialEnds ? "trial-ended" : null)
      } catch (err) {
        console.error("Failed to check subscription status:", err)
      }
    }
    checkStatus()
  }, [])

  if (
    !reason ||
    pathname === "/dashboard/payment" ||
    pathname === "/dashboard/billing"
  ) {
    return null
  }

  const copy =
    reason === "payment-failed"
      ? {
          label: "Payment failed",
          title: "Your Pro payment failed",
          body: "Pro is paused and Free limits apply until the payment succeeds. Creating new agents is paused too. Nothing has been deleted.",
        }
      : reason === "pro-ended"
        ? {
            label: "Pro ended",
            title: "Your Pro plan has ended",
            body: "You are on the Free plan now. To create agents again, pay once for another 30 days of Pro.",
          }
        : {
            label: "Trial ended",
            title: "Your free trial has ended",
            body: "Your 90-day free trial of AgentFlow has ended. Free limits apply, and creating new agents needs a paid plan.",
          }

  return (
    <div className="fixed inset-0 z-[100] bg-black/55 flex items-center justify-center p-4">
      <div className="modal-panel max-w-md w-full p-6 space-y-5 text-center" role="dialog" aria-modal="true" aria-label={copy.title}>
        <div className="h-14 w-14 rounded-[4px] border border-[var(--danger)] flex items-center justify-center text-[var(--danger)] mx-auto">
          <Lock className="w-7 h-7" />
        </div>

        <div className="space-y-2">
          <p className="status-line justify-center">
            <span className="lamp lamp-danger" />
            {copy.label}
          </p>
          <h3 className="text-xl font-semibold text-[var(--text)]">{copy.title}</h3>
          <p className="text-xs text-[var(--muted)] leading-relaxed">{copy.body}</p>
        </div>

        <div className="notice text-left">
          <div className="flex items-center gap-2 font-semibold">
            <ShieldAlert className="icon-sm" />
            <span>Upgrade available:</span>
          </div>
          <p className="text-[var(--muted)] text-[11px] mt-1">
            Pay <strong>once</strong> by card through Stripe (${PLANS.pro.priceCentsPer30Days / 100} for 30 days). It does not renew automatically.
          </p>
        </div>

        <Link href="/dashboard/payment" className="btn btn-primary block w-full">
          <span>Upgrade now</span>
          <ArrowRight className="icon-sm ml-2" />
        </Link>
      </div>
    </div>
  )
}
