"use client";

/**
 * AF-017 — cost + run analytics panel for the dashboard analytics page.
 *
 * Standalone for now: the merge lane mounts this in
 * `src/app/dashboard/analytics/page.tsx` (one import + one `<CostPanel />`
 * line, below the Past-runs table), the same way merge-2 mounted the
 * Copilot panel. It fetches only `/api/analytics` — the caller's own
 * numbers, never another user's — and every cost figure it shows is
 * labelled an estimate, because the rates behind it are the lane's
 * own editable labels, not live provider prices. Runs whose tokens
 * were never reported say "cost unknown" instead of showing a
 * made-up number.
 */

import * as React from "react";

import { formatDuration } from "@/lib/format";

type CostRun = {
  runId: string;
  agentName: string | null;
  model: string | null;
  estimatedCostUsd: number | null;
  tokensKnown: boolean;
  steps: Array<{ name: string; type: string; status: string; durationMs: number }>;
};

type AnalyticsPayload = {
  guest?: boolean;
  truncated?: boolean;
  totals: {
    total: number;
    execTotal: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    inProgress: number;
    avgDurationMs: number | null;
    successRate: number | null;
  };
  slowestSteps: Array<{ name: string; type: string; calls: number; avgDurationMs: number }>;
  mostFailedSteps: Array<{ name: string; type: string; failures: number; calls: number }>;
  cost: {
    estimated: boolean;
    ratesNote: string;
    thresholdUsd: number;
    totalEstimatedUsd: number;
    knownCostRuns: number;
    unknownCostRuns: number;
    byAgent: Array<{
      agentId: string | null;
      agentName: string | null;
      estimatedCostUsd: number;
      knownCostRuns: number;
      unknownCostRuns: number;
    }>;
    topRuns: CostRun[];
    flagged: CostRun[];
  };
  runs: Array<{
    id: string;
    agentName: string | null;
    status: string | null;
    label: string;
    lamp: string;
    model: string | null;
    estimatedCostUsd: number | null;
    tokensKnown: boolean;
  }>;
};

function formatUsd(value: number | null): string {
  if (value === null) return "cost unknown";
  // A real sub-cent cost must not round to a fake $0.00.
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${value.toFixed(2)}`;
}

export function CostPanel() {
  const [data, setData] = React.useState<AnalyticsPayload | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    fetch("/api/analytics", { credentials: "include" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("Analytics could not be loaded."))))
      .then((payload: AnalyticsPayload) => {
        if (!cancelled) setData(payload);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Analytics could not be loaded.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return <p className="text-sm text-[var(--muted)]">{error}</p>;
  if (!data) return <p className="text-sm text-[var(--muted)]">Loading cost and run analytics…</p>;
  if (data.guest) return <p className="text-sm text-[var(--muted)]">Log in to see your run and cost analytics.</p>;

  const { totals, cost } = data;
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">Runs &amp; cost</h2>
        <p className="text-sm text-[var(--muted)]">
          Counted from your own runs. {cost.ratesNote}
        </p>
        {data.truncated && (
          <p className="text-sm text-[var(--muted)]" role="note">
            You have more runs than one report reads, so these figures cover your most
            recent runs only — not your whole history.
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <div className="text-xs text-[var(--muted)]">Runs</div>
          <div className="font-mono text-lg tabular-nums">{totals.execTotal}</div>
        </div>
        <div>
          <div className="text-xs text-[var(--muted)]">Success rate</div>
          <div className="font-mono text-lg tabular-nums">
            {totals.successRate === null ? "—" : `${Math.round(totals.successRate * 100)}%`}
          </div>
        </div>
        <div>
          <div className="text-xs text-[var(--muted)]">Average run</div>
          <div className="font-mono text-lg tabular-nums">{formatDuration(totals.avgDurationMs)}</div>
        </div>
        <div>
          <div className="text-xs text-[var(--muted)]">Estimated cost</div>
          <div className="font-mono text-lg tabular-nums">{formatUsd(cost.totalEstimatedUsd)}</div>
          <div className="text-xs text-[var(--muted)]">
            {cost.knownCostRuns} priced / {cost.unknownCostRuns} cost unknown
          </div>
        </div>
      </div>

      {cost.byAgent.length > 0 && (
        <div className="overflow-x-auto">
          <table className="ledger-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th className="text-right">Estimated cost</th>
                <th className="text-right">Priced runs</th>
                <th className="text-right">Cost unknown</th>
              </tr>
            </thead>
            <tbody>
              {cost.byAgent.map((agent) => (
                <tr key={agent.agentId ?? "none"}>
                  <td className="text-xs">{agent.agentName ?? "Agent name not recorded"}</td>
                  <td className="text-right font-mono text-xs tabular-nums">{formatUsd(agent.estimatedCostUsd)}</td>
                  <td className="text-right font-mono text-xs tabular-nums">{agent.knownCostRuns}</td>
                  <td className="text-right font-mono text-xs tabular-nums">{agent.unknownCostRuns}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {cost.flagged.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">
            Over the ${cost.thresholdUsd.toFixed(2)} cost flag ({cost.flagged.length})
          </h3>
          <p className="text-xs text-[var(--muted)]">
            Report-only: flagged runs keep running — this list only shows you which runs cost the most.
          </p>
          <ul className="space-y-1 text-xs">
            {cost.flagged.map((run) => (
              <li key={run.runId}>
                {run.agentName ?? "Agent name not recorded"} · {run.model ?? "unknown model"} · {formatUsd(run.estimatedCostUsd)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {cost.topRuns.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Most expensive runs</h3>
          <div className="overflow-x-auto">
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Model</th>
                  <th className="text-right">Estimated cost</th>
                  <th>Steps</th>
                </tr>
              </thead>
              <tbody>
                {cost.topRuns.map((run) => (
                  <tr key={run.runId}>
                    <td className="text-xs">{run.agentName ?? "Agent name not recorded"}</td>
                    <td className="text-xs text-[var(--muted)]">{run.model ?? "—"}</td>
                    <td className="text-right font-mono text-xs tabular-nums">
                      {formatUsd(run.estimatedCostUsd)}
                      {!run.tokensKnown && <span className="text-[var(--muted)]"> (tokens unknown)</span>}
                    </td>
                    <td className="text-xs text-[var(--muted)]">
                      {run.steps.length > 0
                        ? run.steps.map((s) => `${s.name} (${s.status})`).join(" · ")
                        : "No steps recorded"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data.mostFailedSteps.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Most-failed steps</h3>
          <ul className="space-y-1 text-xs">
            {data.mostFailedSteps.map((step) => (
              <li key={`${step.type}:${step.name}`}>
                {step.name} ({step.type}) — {step.failures} failure{step.failures !== 1 ? "s" : ""} in {step.calls} call
                {step.calls !== 1 ? "s" : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
