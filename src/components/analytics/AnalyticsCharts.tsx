"use client";

/**
 * C4a: the analytics charts (recharts) load on demand. The analytics page
 * renders instantly without the chart library; this chunk loads after
 * hydration. Props carry the already-computed rows — no data fetching moved
 * here, only the chart rendering. The empty states use the same markup as
 * the page's EmptyState.
 */
import * as React from "react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as ChartTooltip,
  Legend,
} from "recharts";

export type AnalyticsSizeRow = { name: string; nodes: number; edges: number };
export type AnalyticsProviderRow = { name: string; count: number };

export default function AnalyticsCharts({
  sizeRows,
  providerRows,
  sizeMetric,
  onSizeMetricChange,
}: {
  sizeRows: AnalyticsSizeRow[];
  providerRows: AnalyticsProviderRow[];
  sizeMetric: "nodes" | "edges";
  onSizeMetricChange: (metric: "nodes" | "edges") => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-3">
      <section className="lg:col-span-2">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">Workflow size by agent</h2>
            <p className="text-xs text-[var(--muted)]">Counted from each saved agent.</p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => onSizeMetricChange("nodes")}
              className={sizeMetric === "nodes" ? "btn btn-secondary min-h-[44px]" : "btn btn-ghost min-h-[44px]"}
              aria-pressed={sizeMetric === "nodes"}
            >
              Steps
            </button>
            <button
              type="button"
              onClick={() => onSizeMetricChange("edges")}
              className={sizeMetric === "edges" ? "btn btn-secondary min-h-[44px]" : "btn btn-ghost min-h-[44px]"}
              aria-pressed={sizeMetric === "edges"}
            >
              Connections
            </button>
          </div>
        </div>

        <div className="min-h-[220px] w-full">
          {sizeRows.length === 0 ? (
            <div className="border-t border-b border-[var(--border)] py-6">
              <p className="text-xs font-semibold">No workflows to chart yet</p>
              <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--muted)]">Create an agent and draw its flow — its steps will show up here.</p>
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={sizeRows} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" opacity={0.7} />
                <XAxis dataKey="name" stroke="var(--muted)" fontSize={11} tickLine={false} />
                <YAxis stroke="var(--muted)" fontSize={11} tickLine={false} allowDecimals={false} />
                <ChartTooltip
                  contentStyle={{
                    backgroundColor: "var(--surface)",
                    borderColor: "var(--border-strong)",
                    borderRadius: "2px",
                    fontSize: "12px",
                    color: "var(--text)",
                  }}
                />
                <Legend wrapperStyle={{ fontSize: "12px", marginTop: "10px" }} />
                <Bar
                  dataKey={sizeMetric}
                  fill="var(--accent)"
                  radius={[2, 2, 0, 0]}
                  name={sizeMetric === "nodes" ? "Steps" : "Connections"}
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </section>

      <section>
        <div className="mb-4">
          <h2 className="text-base font-semibold">Agents by AI service</h2>
          <p className="text-xs text-[var(--muted)]">The AI service picked for each agent.</p>
        </div>

        <div className="min-h-[220px] w-full">
          {providerRows.length === 0 ? (
            <div className="border-t border-b border-[var(--border)] py-6">
              <p className="text-xs font-semibold">Nothing configured yet</p>
              <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--muted)]">Pick an AI service while creating an agent.</p>
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={providerRows} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" opacity={0.7} />
                <XAxis dataKey="name" stroke="var(--muted)" fontSize={11} tickLine={false} />
                <YAxis stroke="var(--muted)" fontSize={11} tickLine={false} allowDecimals={false} />
                <ChartTooltip
                  contentStyle={{
                    backgroundColor: "var(--surface)",
                    borderColor: "var(--border-strong)",
                    borderRadius: "2px",
                    fontSize: "12px",
                    color: "var(--text)",
                  }}
                />
                <Bar dataKey="count" fill="var(--accent)" radius={[2, 2, 0, 0]} name="Agents" />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </section>
    </div>
  );
}
