"use client"

import * as React from "react"
import { CreditCard, Check, Loader2 } from "lucide-react"
import { PLANS } from "@/lib/billing/plans"

type Profile = {
  email?: string
  subscriptionStatus?: string
  subscriptionPlan?: string
  subscriptionEndsAt?: string | null
  trialEndsAt?: string | null
  createdAt?: string | null
}

const DAY_MS = 24 * 60 * 60 * 1000

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  })
}

export function BillingSection() {
  // Session return & status check
  const [verifyingSession, setVerifyingSession] = React.useState(false)
  const [sessionSuccessMsg, setSessionSuccessMsg] = React.useState("")
  const [sessionErrorMsg, setSessionErrorMsg] = React.useState("")
  const [checkoutError, setCheckoutError] = React.useState("")
  const [profile, setProfile] = React.useState<Profile | null>(null)
  const [profileState, setProfileState] = React.useState<"loading" | "ready" | "error">("loading")

  // The clock lives in state (refreshed once a minute) so renders stay pure.
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  const fetchProfile = React.useCallback(async () => {
    try {
      const res = await fetch("/api/auth/profile")
      if (!res.ok) {
        setProfileState("error")
        return
      }
      const data = await res.json()
      setProfile(data.user || null)
      setProfileState("ready")
    } catch (err) {
      console.error("Error fetching profile:", err)
      setProfileState("error")
    }
  }, [])

  const verifySession = React.useCallback(async (sessionId: string) => {
    setVerifyingSession(true)
    setSessionErrorMsg("")
    try {
      const res = await fetch("/api/payments/verify-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.success) {
        setSessionSuccessMsg(data.message)
        fetchProfile()
      } else {
        setSessionErrorMsg(data.error || `Payment verification failed (HTTP ${res.status}). Your payment may still have gone through — try again, or contact support.`)
      }
    } catch (err) {
      setSessionErrorMsg(err instanceof Error ? err.message : "Could not reach the payment verification service.")
    } finally {
      setVerifyingSession(false)
    }
  }, [fetchProfile])

  React.useEffect(() => {
    void (async () => {
      await fetchProfile()

      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search)
        const sessionId = params.get("session_id")
        const success = params.get("success")

        if (sessionId && success === "true") {
          await verifySession(sessionId)
        }
      }
    })()
  }, [fetchProfile, verifySession])

  const [isRedirectingStripe, setIsRedirectingStripe] = React.useState(false)

  const handleStripeCheckout = async () => {
    setIsRedirectingStripe(true)
    setCheckoutError("")
    try {
      // The price and mode are fixed on the server; the client sends no
      // plan, amount or line items.
      const res = await fetch("/api/payments/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.url) {
        window.location.href = data.url
      } else {
        setCheckoutError(data.error || "Could not open the payment page")
      }
    } catch (err: unknown) {
      setCheckoutError("Could not reach the payment page: " + (err instanceof Error ? err.message : "Unknown error"))
    } finally {
      setIsRedirectingStripe(false)
    }
  }

  // Plan state, judged the same way the server gates judge it: Pro only
  // while the paid term is live (active, or canceled but paid up), past
  // due is paused, an ended term or trial is Free.
  const endsAtMs = profile?.subscriptionEndsAt
    ? new Date(profile.subscriptionEndsAt).getTime()
    : null
  const isPro =
    profileState === "ready" &&
    profile?.subscriptionPlan === "pro" &&
    (profile?.subscriptionStatus === "active" || profile?.subscriptionStatus === "canceled") &&
    endsAtMs !== null &&
    endsAtMs > now
  const isCanceledPaidUp = isPro && profile?.subscriptionStatus === "canceled"
  const isPastDue =
    profile?.subscriptionPlan === "pro" &&
    (profile?.subscriptionStatus === "past_due" ||
      profile?.subscriptionStatus === "unpaid" ||
      profile?.subscriptionStatus === "incomplete" ||
      profile?.subscriptionStatus === "incomplete_expired")
  const isDisputed =
    profile?.subscriptionPlan === "pro" && profile?.subscriptionStatus === "disputed"
  const isExpiredPro =
    profileState === "ready" &&
    profile?.subscriptionPlan === "pro" &&
    !isPro &&
    !isPastDue &&
    !isDisputed
  const trialEndsMs = profile?.trialEndsAt
    ? new Date(profile.trialEndsAt).getTime()
    : profile?.createdAt
      ? new Date(profile.createdAt).getTime() + 90 * DAY_MS
      : null
  const trialDaysLeft =
    trialEndsMs !== null ? Math.max(0, Math.ceil((trialEndsMs - now) / DAY_MS)) : null
  const trialExpired =
    profileState === "ready" &&
    profile?.subscriptionPlan !== "pro" &&
    trialEndsMs !== null &&
    trialEndsMs <= now
  const proDaysLeft = isPro && endsAtMs !== null ? Math.ceil((endsAtMs - now) / DAY_MS) : null

  const free = PLANS.free.limits
  const pro = PLANS.pro.limits
  const proPrice = `$${(PLANS.pro.priceCentsPer30Days / 100).toFixed(0)}`

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-sm font-semibold uppercase tracking-wider text-[var(--text)]">Your plan and payment</h3>
        <p className="text-xs text-[var(--muted)]">Your free trial, your plan, and how to pay.</p>
      </div>

      {profileState === "error" && (
        <div className="notice notice-danger" role="alert">
          We could not load your current plan, so the plan cards below may not show which plan you are on. Refresh the page to try again.
        </div>
      )}

      {sessionErrorMsg && (
        <div className="notice notice-danger" role="alert">
          <p className="font-semibold">Payment verification failed</p>
          <p>{sessionErrorMsg}</p>
          <button
            type="button"
            className="btn btn-secondary mt-2"
            onClick={() => {
              const params = new URLSearchParams(window.location.search)
              const sessionId = params.get("session_id")
              if (sessionId) void verifySession(sessionId)
            }}
            disabled={verifyingSession}
          >
            {verifyingSession ? "Verifying…" : "Try verifying again"}
          </button>
        </div>
      )}

      {checkoutError && (
        <div className="notice notice-danger" role="alert">
          {checkoutError}
        </div>
      )}

      {sessionSuccessMsg && (
        <div className="notice">
          <span className="flex items-center gap-3">
            <Check className="icon-sm text-[var(--accent)] shrink-0" />
            <span>
              <span className="block font-semibold">Payment verified</span>
              <span className="block text-[var(--muted)] mt-0.5">{sessionSuccessMsg}</span>
            </span>
          </span>
        </div>
      )}

      {isPro && endsAtMs !== null && (
        <div className="panel">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <Check className="icon-sm text-[var(--accent)] shrink-0 mt-0.5" />
              <div>
                <h5 className="font-semibold text-[var(--text)] text-sm">
                  {isCanceledPaidUp ? "Pro plan ends soon" : "Pro plan is active"}
                </h5>
                <p className="text-xs text-[var(--muted)] mt-0.5">
                  {isCanceledPaidUp
                    ? `Your Pro plan runs until ${formatDate(endsAtMs)} (${proDaysLeft} ${proDaysLeft === 1 ? "day" : "days"} left), then moves to Free. `
                    : `Your Pro access runs until ${formatDate(endsAtMs)} (${proDaysLeft} ${proDaysLeft === 1 ? "day" : "days"} left). `}
                  Your plan is linked to <strong className="text-[var(--text)] font-mono text-[11px] break-all">{profile?.email}</strong>.
                </p>
              </div>
            </div>
            <span className="status-line shrink-0">
              <span className="lamp lamp-ok" />
              {isCanceledPaidUp ? "Ending" : "Active"}
            </span>
          </div>
        </div>
      )}

      {isPastDue && (
        <div className="notice notice-warn" role="alert">
          Your last payment failed, so Pro is paused and Free limits apply until the payment succeeds. Creating new agents is paused too. Nothing has been deleted.
        </div>
      )}

      {isDisputed && (
        <div className="notice notice-warn" role="alert">
          Your bank disputed the payment for Pro, so Pro is paused and Free limits apply while the dispute is open. If the dispute is decided in our favour, your Pro term is restored as it was. Nothing has been deleted.
        </div>
      )}

      {isExpiredPro && (
        <div className="notice notice-warn" role="alert">
          Your Pro plan has ended{endsAtMs !== null && !Number.isNaN(endsAtMs) ? ` (it ran until ${formatDate(endsAtMs)})` : ""}. You are on the Free plan now.
        </div>
      )}

      {/* Pricing Tiers — numbers come from PLANS, the same definition the
          server enforces, so the cards cannot promise more than the gates. */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Free Trial Tier */}
        <div className="panel relative">
          <div className="flex justify-between items-start gap-3 mb-4 flex-wrap">
            <div>
              <span className="text-[11px] uppercase font-semibold text-[var(--accent)] tracking-wider">
                {profileState === "ready" && !isPro ? "Current Plan" : "Free"}
              </span>
              <h4 className="text-lg font-semibold text-[var(--text)] mt-1">
                {trialExpired ? "Free" : "90-Day Free Trial"}
              </h4>
            </div>
            <div className="text-right">
              <span className="text-2xl font-semibold text-[var(--text)] font-mono">$0</span>
              <span className="text-xs text-[var(--muted)]"> / 90 Days</span>
            </div>
          </div>
          <p className="text-xs text-[var(--muted)] mb-4">
            {trialExpired
              ? "Your free trial has ended. Free limits apply, and creating new agents needs Pro."
              : profileState === "ready" && !isPro && trialDaysLeft !== null
                ? `You have ${trialDaysLeft} ${trialDaysLeft === 1 ? "day" : "days"} of free trial left, within the Free limits below.`
                : "Start free for 90 days, within the Free limits below."}
          </p>
          <ul className="space-y-2 text-xs text-[var(--muted)] mb-6">
            <li className="flex items-center gap-2"><Check className="icon-sm text-[var(--accent)]" /> Create up to {free.agents} AI agents</li>
            <li className="flex items-center gap-2"><Check className="icon-sm text-[var(--accent)]" /> {free.runsPerMonth.toLocaleString("en-GB")} agent runs a month</li>
            <li className="flex items-center gap-2"><Check className="icon-sm text-[var(--accent)]" /> {free.kbDocuments} knowledge-base documents</li>
          </ul>
        </div>

        {/* Pro Tier */}
        <div className="panel relative border-[var(--accent)]">
          <span className="absolute -top-3 right-6 bg-[var(--surface)] border border-[var(--accent)] text-[var(--accent)] font-semibold text-[11px] uppercase tracking-wider px-2.5 py-0.5 rounded-[2px]">
            Recommended
          </span>
          <div className="flex justify-between items-start gap-3 mb-4 flex-wrap">
            <div>
              <span className="text-[11px] uppercase font-semibold text-[var(--muted)] tracking-wider">
                {isPro ? "Current Plan" : "Paid Plan"}
              </span>
              <h4 className="text-lg font-semibold text-[var(--text)] mt-1">AgentFlow Pro</h4>
            </div>
            <div className="text-right">
              {/* Stripe charges the fixed USD price in PLANS/payments; a
                  rupee figure here would quote a price nobody is charged. */}
              <span className="text-2xl font-semibold text-[var(--text)] font-mono">{proPrice}</span>
              <span className="text-xs text-[var(--muted)]"> one-time · 30 days</span>
            </div>
          </div>
          <p className="text-xs text-[var(--muted)] mb-4">
            Higher limits for 30 days per payment. It does not renew or charge you automatically; buying again adds 30 days to the time you have left.
          </p>
          <ul className="space-y-2 text-xs text-[var(--muted)] mb-6">
            <li className="flex items-center gap-2"><Check className="icon-sm text-[var(--accent)]" /> Create up to {pro.agents} AI agents</li>
            <li className="flex items-center gap-2"><Check className="icon-sm text-[var(--accent)]" /> {pro.runsPerMonth.toLocaleString("en-GB")} agent runs a month</li>
            <li className="flex items-center gap-2"><Check className="icon-sm text-[var(--accent)]" /> {pro.kbDocuments} knowledge-base documents</li>
          </ul>
        </div>
      </div>

      {/* Payment Selection Box */}
      <div className="panel">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text)] mb-4">How to pay</h4>

        {/* Stripe Section */}
        <div className="space-y-4 text-xs">
          <p className="text-[var(--muted)]">
            Pay once by card through Stripe. Each {proPrice} payment gives you 30 days
            of Pro access{isPro ? ", added to the time you have left" : ""}; it does not renew or charge you automatically.
          </p>

          <button type="button" onClick={handleStripeCheckout} disabled={isRedirectingStripe} className="btn btn-primary">
            {isRedirectingStripe && <Loader2 className="icon-sm mr-2 animate-spin" />}
            <CreditCard className="icon-sm mr-2" />
            {isPro ? `Add 30 more days — pay ${proPrice} once with Stripe` : `Pay ${proPrice} once for 30 days with Stripe`}
          </button>
        </div>
      </div>
    </div>
  )
}
