'use client';

import * as React from 'react';
import { CreditCard } from 'lucide-react';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { BillingSection } from '@/components/billing/BillingSection';
import { PLANS } from '@/lib/billing/plans';

type UsageFigure = { used: number; limit: number };

type BillingSummary = {
  plan: 'free' | 'pro';
  limits: { runsPerMonth: number; agents: number; kbDocuments: number };
  usage: {
    plan: string;
    runs: UsageFigure;
    agents: UsageFigure;
    kbDocuments: UsageFigure;
  };
  month: string;
  subscription: { plan: string | null; status: string | null; endsAt: string | null; notice: string | null };
};

const USAGE_ROWS: Array<{ key: keyof BillingSummary['usage']; label: string; hint: string }> = [
  { key: 'runs', label: 'Runs this month', hint: 'Agent runs started' },
  { key: 'agents', label: 'Agents', hint: 'Agents you own' },
  { key: 'kbDocuments', label: 'Knowledge-base documents', hint: 'Documents in your knowledge bases' },
];

const STATUS_LABEL: Record<string, string> = {
  active: 'active',
  trialing: 'free trial',
  canceled: 'ends at period end',
  expired: 'expired',
  past_due: 'payment failed — Pro paused',
  unpaid: 'payment failed — Pro paused',
  incomplete: 'payment incomplete — Pro paused',
  incomplete_expired: 'payment incomplete — Pro paused',
  pending_approval: 'payment being checked',
  disputed: 'payment disputed — Pro paused',
};

/** "2026-11" (the billing month key) → "November 2026". A key that does
 *  not parse is shown as-is — never a wrong date. */
function formatMonthKey(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month)
  if (!match) return month
  const year = Number(match[1])
  const monthIndex = Number(match[2]) - 1
  if (monthIndex < 0 || monthIndex > 11) return month
  const date = new Date(Date.UTC(year, monthIndex, 1))
  if (Number.isNaN(date.getTime())) return month
  return date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

export default function BillingPage() {
  const [summary, setSummary] = React.useState<BillingSummary | null>(null);
  const [error, setError] = React.useState('');

  React.useEffect(() => {
    void (async () => {
      try {
        const res = await fetch('/api/billing');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(data.error || `Could not load billing (HTTP ${res.status}).`);
          return;
        }
        setSummary(data as BillingSummary);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not reach the billing service.');
      }
    })();
  }, []);

  return (
    <DashboardLayout>
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="space-y-1">
          <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
            <CreditCard className="icon-lg text-[var(--accent)]" />
            Billing
          </h2>
          <p className="text-xs text-[var(--muted)]">Your plan, your usage against its limits, and how to pay.</p>
        </div>

        {error && (
          <div className="notice notice-danger" role="alert">
            {error}
          </div>
        )}

        {!summary && !error && (
          <p className="text-xs text-[var(--muted)]">Loading your plan and usage…</p>
        )}

        {summary?.subscription.notice && (
          <div className="notice notice-warn" role="alert">
            {summary.subscription.notice}
          </div>
        )}

        {summary && (
          <div className="panel">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
              <div>
                <span className="text-[11px] uppercase font-semibold text-[var(--accent)] tracking-wider">Current plan</span>
                <h4 className="text-lg font-semibold text-[var(--text)] mt-1">
                  {summary.plan === 'pro' ? 'AgentFlow Pro' : 'Free'}
                  {summary.subscription.status ? (
                    <span className="text-xs text-[var(--muted)] font-normal">
                      {' '}· {STATUS_LABEL[summary.subscription.status] ?? summary.subscription.status}
                    </span>
                  ) : null}
                </h4>
              </div>
              <span className="text-xs text-[var(--muted)]">Usage for {formatMonthKey(summary.month)}</span>
            </div>
            <ul className="space-y-4">
              {USAGE_ROWS.map((row) => {
                const figure = summary.usage[row.key] as UsageFigure;
                const pct = figure.limit > 0 ? Math.min(100, Math.round((figure.used / figure.limit) * 100)) : 0;
                const over = figure.used >= figure.limit;
                return (
                  <li key={row.key}>
                    <div className="flex justify-between gap-3 text-xs mb-1">
                      <span className="min-w-0 text-[var(--text)]">
                        {row.label} <span className="text-[var(--muted)]">— {row.hint}</span>
                      </span>
                      <span className={`shrink-0 whitespace-nowrap font-mono ${over ? 'text-[var(--danger)]' : 'text-[var(--muted)]'}`}>
                        {figure.used} / {figure.limit}
                        {over ? ' — limit reached' : ''}
                      </span>
                    </div>
                    <div className="h-2 rounded border border-[var(--border)] bg-[var(--surface-2)] overflow-hidden" role="progressbar" aria-valuenow={Math.min(figure.used, figure.limit)} aria-valuemax={figure.limit} aria-label={row.label}>
                      <div className="h-full bg-[var(--accent)]" style={{ width: `${pct}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
            <p className="text-xs text-[var(--muted)] mt-4">
              {summary.plan === 'free'
                ? `On the Free plan. Upgrade to Pro for ${PLANS.pro.limits.runsPerMonth.toLocaleString('en-GB')} runs a month, ${PLANS.pro.limits.agents} agents and ${PLANS.pro.limits.kbDocuments} knowledge-base documents.`
                : 'On the Pro plan — the highest plan.'}
            </p>
          </div>
        )}

        <BillingSection />
      </div>
    </DashboardLayout>
  );
}
