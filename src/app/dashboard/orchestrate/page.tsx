"use client";

import * as React from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import {
  Play, Loader2, ListOrdered, BrainCircuit, Zap, RefreshCw, Square,
  Users, MessagesSquare,
} from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { formatDuration, statusWord } from "@/lib/format";
import { statusLampFor } from "@/components/ui/statusLamp";
import { isAgentPaused } from "@/lib/agents/status";
import { Card, CardTitle, CardDescription } from "@/components/ui/Card";
import {
  AGENT_CHAT_TURN_CAP,
  freeTierQuotaWarning,
  validateAgentChatPick,
} from "@/lib/agentChatRules";
/**
 * G3a (gap-close): the transcript loads on demand. It only renders for
 * team runs or runs with messages, so it is kept out of the initial
 * bundle; the placeholder below is what shows while its chunk
 * loads. `ssr: false` — the transcript is interaction-only, never first
 * paint, and the page itself is a client component.
 */
const TeamConversation = dynamic(
  () => import("@/components/runs/TeamConversation").then((m) => ({ default: m.TeamConversation })),
  {
    ssr: false,
    loading: () => (
      <div className="panel rounded-md p-4" role="status" aria-label="Loading conversation">
        <p className="text-xs font-semibold">Loading conversation…</p>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          The team conversation is loading.
        </p>
      </div>
    ),
});
import { distinctAgentIds } from "@/lib/teamConversation";
import { Button } from "@/components/ui/Button";
import { Textarea } from "@/components/ui/Textarea";
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from "@/components/ui/Table";

type Agent = {
  _id: string;
  name: string;
  role?: string;
  status?: string;
  capabilities?: Array<{ name: string; description?: string }>;
};

type OrchestrationTask = {
  _id?: string;
  id?: string;
  title: string;
  agentId?: string;
  status: string;
  durationMs?: number;
  error?: string;
};

type OrchestrationMessage = {
  _id?: string;
  id?: string;
  type: string;
  fromAgentId?: string;
  toAgentId?: string;
  text?: string;
  payload?: unknown;
  createdAt: string | Date;
};

type OrchestrationEvent = {
  _id?: string;
  type: string;
  agentId?: string;
  payload?: unknown;
  createdAt: string | Date;
};

type OrchestrationResult = {
  runId: string;
  status: string;
  output?: unknown;
  tasksCompleted: number;
  tasksFailed: number;
  messagesCreated: number;
  durationMs: number;
  tasks?: OrchestrationTask[];
  messages?: OrchestrationMessage[];
  events?: OrchestrationEvent[];
};

type Mode = "sequential" | "parallel" | "supervisor";

const MODES: Array<{ id: Mode; label: string; description: string; icon: React.FC<{ className?: string }> }> = [
  { id: "sequential", label: "One after another", description: "Helpers take turns, in order.", icon: ListOrdered },
  { id: "parallel", label: "At the same time", description: "Helpers work side by side.", icon: Zap },
  { id: "supervisor", label: "Let AI plan it", description: "AI splits your request into jobs and hands them out.", icon: BrainCircuit },
];

/** Lamp for a run/task status. Completed is good standing (teal),
 *  failed is denied (red), running is work in progress (dev blue),
 *  waiting/retrying/paused await action (amber), pending is queued (grey). */
const ORCHESTRATE_STATUS_LAMP: Record<string, string> = {
  completed: "lamp-ok",
  failed: "lamp-danger",
  running: "lamp-dev",
  pending: "lamp-soon",
  waiting: "lamp-paused",
  retrying: "lamp-paused",
  paused: "lamp-paused",
};

/** Plain words for the timeline's event codes ("task.completed" means
 *  nothing to a layman). Unknown codes fall back to the raw code. */
function eventWords(type: string): string {
  const words: Record<string, string> = {
    "run.started": "Run started",
    "run.completed": "Run finished",
    "run.failed": "Run didn't work",
    "run.paused": "Run paused",
    "run.resumed": "Run continued",
    "run.cancelled": "Run stopped",
    "task.created": "Job made",
    "task.assigned": "Job given to a helper",
    "task.started": "Job started",
    "task.completed": "Job finished",
    "task.failed": "Job didn't work",
    "task.retrying": "Trying the job again",
    "task.retry.failed": "Try again didn't work",
    "task.retry.succeeded": "Try again worked",
    "message.created": "Message sent",
    "message.delivered": "Message delivered",
    "evaluation.created": "Answer checked",
    error: "Something went wrong",
  };
  return words[type] ?? type;
}

/** An agent as the pickers see it. `status` is read defensively — the
 *  agent type gains 'paused' in Lane B, and older records may not carry
 *  the field at all. */
export type PickerAgent = {
  _id: string;
  name: string;
  role?: string;
  status?: unknown;
};

/** How an agent reads in every picker: name and role, plus a "Paused"
 *  label when it is paused — paused agents stay visible, never hidden. */
export function agentOptionLabel(agent: PickerAgent): string {
  const label = `${agent.name} (${agent.role || "general"})`;
  return isAgentPaused(agent) ? `${label} — Paused` : label;
}

/** The Second-agent list hides the First-agent pick, so the same agent
 *  can never be picked twice (F2). */
export function chatSecondAgentOptions(
  agents: PickerAgent[],
  firstAgentId: string,
): PickerAgent[] {
  return agents.filter((a) => a._id !== firstAgentId);
}

/** Plain words when a picked chat agent is paused, else null. The chat
 *  stays blocked while either pick is paused — never silently swapped
 *  for another agent (S6). */
export function chatPausedNote(
  agentA: PickerAgent | undefined,
  agentB: PickerAgent | undefined,
): string | null {
  const paused = [agentA, agentB].find((a) => isAgentPaused(a));
  if (!paused) return null;
  return `"${paused.name}" is paused — start it again from your agents list before starting the chat.`;
}

export type TeamRunPick =
  | { ok: true; agent: PickerAgent; agentId: string }
  | { ok: false; error: string };

/** Which agent a team run will actually run. The CHOSEN agent — never
 *  the first agent in the list when another was picked (F1) — and never
 *  a different agent when the picked one cannot run (F3): a deleted
 *  pick or a paused pick is refused in plain words. */
export function resolveTeamRunAgent(
  agents: PickerAgent[],
  pickedId: string,
): TeamRunPick {
  if (agents.length === 0) {
    return { ok: false, error: "No agents available. Create one first." };
  }
  if (!pickedId) {
    return { ok: false, error: "Pick a helper first." };
  }
  const agent = agents.find((a) => a._id === pickedId);
  if (!agent) {
    return {
      ok: false,
      error: "That helper is no longer here — pick another helper from the list.",
    };
  }
  if (isAgentPaused(agent)) {
    return {
      ok: false,
      error: `"${agent.name}" is paused — start it again from your agents list before running it.`,
    };
  }
  return { ok: true, agent, agentId: agent._id };
}

export type TeamRunRequest =
  | { ok: true; body: { agentId: string; input: string; mode: Mode } }
  | { ok: false; error: string };

/** The exact body POSTed to /api/orchestrate for a team run: the chosen
 *  agent's id, the request as written, and the chosen way of working
 *  together. Built only from the resolved pick, so a run can never
 *  carry the wrong agent's id. */
export function buildTeamRunRequest(
  agents: PickerAgent[],
  pickedId: string,
  input: string,
  mode: Mode,
): TeamRunRequest {
  const pick = resolveTeamRunAgent(agents, pickedId);
  if (!pick.ok) return pick;
  if (!input.trim()) {
    return { ok: false, error: "Write what you want done first." };
  }
  return { ok: true, body: { agentId: pick.agentId, input, mode } };
}

export default function OrchestratePage() {
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [loadingAgents, setLoadingAgents] = React.useState(true);

  const [input, setInput] = React.useState("");
  const [mode, setMode] = React.useState<Mode>("sequential");
  // The team-run helper pick (F1): the user chooses, the run sends the
  // CHOSEN agent's id — never agents[0] when another was picked.
  const [helperAgentId, setHelperAgentId] = React.useState("");
  const [isRunning, setIsRunning] = React.useState(false);
  const [runResult, setRunResult] = React.useState<OrchestrationResult | null>(null);
  const [runError, setRunError] = React.useState<string | null>(null);
  const [polling, setPolling] = React.useState(false);

  // Chat between agents (Job 3, Phase 2 — Lane F, D7): the entry picks
  // two agents and a task, then opens the testing sandbox with them
  // picked — the chat itself starts there, so this page never spends
  // LLM calls. The pick guard and the quota warning are the shared
  // rules from the TeamConversation module, the same ones the sandbox
  // enforces at Start.
  const [entryAgentAId, setEntryAgentAId] = React.useState("");
  const [entryAgentBId, setEntryAgentBId] = React.useState("");
  const [entryTask, setEntryTask] = React.useState("");
  const entryPick = validateAgentChatPick(entryAgentAId, entryAgentBId, agents.length);
  const entryAgentA = agents.find((a) => a._id === entryAgentAId);
  const entryAgentB = agents.find((a) => a._id === entryAgentBId);
  // A paused pick blocks the chat with plain words (S6) — the sandbox
  // never gets a paused agent, and no other agent is swapped in.
  const entryPausedNote = chatPausedNote(entryAgentA, entryAgentB);
  const entryQuotaWarning = freeTierQuotaWarning(AGENT_CHAT_TURN_CAP);
  const entryHref =
    `/testing-sandbox?chat=1` +
    `&agentA=${encodeURIComponent(entryAgentAId)}` +
    `&agentB=${encodeURIComponent(entryAgentBId)}` +
    `&task=${encodeURIComponent(entryTask.trim())}`;

  React.useEffect(() => {
    let cancelled = false;
    fetch("/api/agents", { credentials: "include" })
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (!cancelled) setAgents(Array.isArray(data) ? data : []);
      })
      .catch(() => undefined)
      .finally(() => { if (!cancelled) setLoadingAgents(false); });
    return () => { cancelled = true; };
  }, []);

  // The Helper select defaults to the first agent (F1) — a default, not
  // a substitution: once the user has picked, the pick is never silently
  // moved to another agent, even if the picked agent leaves the list.
  // Derived, not stored in an effect, so the pick never flashes.
  const effectiveHelperAgentId = helperAgentId || agents[0]?._id || "";

  // What the Helper select is pointing at right now — used only for the
  // plain-words note under the select, never to pick a fallback agent.
  const helperPick = resolveTeamRunAgent(agents, effectiveHelperAgentId);

  const handleRun = async () => {
    const request = buildTeamRunRequest(agents, effectiveHelperAgentId, input, mode);
    if (!request.ok) {
      // A deleted or paused pick says so here instead of running a
      // different agent (F3).
      setRunError(request.error);
      return;
    }
    setIsRunning(true);
    setRunError(null);
    setRunResult(null);

    try {
      const res = await fetch("/api/orchestrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        // The chosen agent's id — buildTeamRunRequest resolved it, so
        // this body can never carry the wrong agent.
        body: JSON.stringify(request.body),
      });
      const data = await res.json();
      if (!res.ok) {
        setRunError(data.error || "Running them together failed.");
        return;
      }
      setRunResult(data);
      setPolling(true);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : "Failed to run workflow.");
    } finally {
      setIsRunning(false);
    }
  };

  React.useEffect(() => {
    if (!polling || !runResult?.runId) return;
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/runs/${runResult.runId}/events`, {
          credentials: "include",
        });
        if (res.ok) {
          const events = await res.json();
          setRunResult((prev: OrchestrationResult | null) => (prev ? { ...prev, events } : prev));
        }
      } catch {
        /* keep polling */
      }
    }, 2000);
    return () => clearInterval(interval);
  }, [polling, runResult?.runId]);

  // Deep link: /dashboard/orchestrate?runId=<id> opens an existing run
  // (a past or seeded run) instead of only showing the run just started
  // on this page. The conversation panel below then polls its messages
  // live. Read in an effect so no Suspense boundary is needed.
  React.useEffect(() => {
    const runId = new URLSearchParams(window.location.search).get("runId");
    if (!runId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/runs/${runId}`, { credentials: "include" });
        if (!res.ok || cancelled) return;
        const run = await res.json();
        const tasks: OrchestrationTask[] = Array.isArray(run.tasks) ? run.tasks : [];
        const messages: OrchestrationMessage[] = Array.isArray(run.messages) ? run.messages : [];
        const started = run.startedAt ? new Date(run.startedAt).getTime() : 0;
        const finished = run.finishedAt ? new Date(run.finishedAt).getTime() : 0;
        setRunResult({
          runId: run.id,
          status: run.status,
          output: run.output,
          tasksCompleted: tasks.filter((t) => t.status === "completed").length,
          tasksFailed: tasks.filter((t) => t.status === "failed").length,
          messagesCreated: messages.length,
          durationMs: finished && started ? finished - started : 0,
          tasks,
          messages,
          events: [],
        });
        if (["running", "paused", "queued"].includes(run.status)) setPolling(true);
      } catch {
        /* unknown run id — the page stays on its empty state */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (loadingAgents) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center py-20 gap-3">
          <Loader2 className="icon-lg animate-spin text-[var(--accent)]" />
          <span className="text-xs text-[var(--muted)]">Loading your helpers…</span>
        </div>
      </DashboardLayout>
    );
  }

  // Show a helper's name wherever the run record only kept its id.
  const agentNameById = (id?: string) =>
    !id ? "System" : agents.find((a) => a._id === id)?.name ?? "Another helper";

  return (
    <DashboardLayout>
      <div className="space-y-8 select-none text-left max-w-6xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="font-h1 font-bold text-[var(--text)] flex items-center gap-2">
              <Users className="icon-lg text-[var(--accent)]" />
              Run helpers together
            </h2>
            <p className="text-xs text-muted">
              Ask several helpers to work on one request together. Pick how they share the work below.
            </p>
            <ol className="mt-2 list-none space-y-1 p-0 text-xs leading-relaxed text-muted">
              <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">1.</span><span>Pick a helper and write what you want done.</span></li>
              <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">2.</span><span>Choose how they share the work — one after another, at the same time, or let the AI plan it.</span></li>
              <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">3.</span><span>Press &ldquo;Run them together&rdquo; and wait for the final answer below.</span></li>
              <li className="flex gap-2"><span className="font-bold text-[var(--accent)]">4.</span><span>Check the jobs list to see what each helper did and how long it took.</span></li>
            </ol>
          </div>
          <Link href="/dashboard/agents">
            <Button variant="secondary" size="sm">
              Manage agents
            </Button>
          </Link>
        </div>

        {runError && <div className="notice notice-danger" role="alert">{runError}</div>}

        <Card className="p-6">
          <div className="space-y-5">
            <div className="space-y-1">
              <CardTitle className="text-xs font-bold text-foreground uppercase tracking-wider">
                Run them together
              </CardTitle>
              <CardDescription className="text-[10px]">
                Pick a helper, say what you want done, and choose how they work together.
              </CardDescription>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
              <div className="space-y-2">
                <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
                  Helper
                </label>
                <select
                  className="select w-full text-xs"
                  value={effectiveHelperAgentId}
                  onChange={(e) => setHelperAgentId(e.target.value)}
                >
                  {agents.map((a) => (
                    <option key={a._id} value={a._id}>
                      {agentOptionLabel(a)}
                    </option>
                  ))}
                </select>
                {agents.length === 0 && (
                  <p className="text-[10px] text-[var(--danger)]">No agents found. Create one first.</p>
                )}
                {agents.length > 0 && !helperPick.ok && (
                  <p className="text-[10px] text-[var(--danger)]">{helperPick.error}</p>
                )}
              </div>

              <div className="space-y-2 lg:col-span-2">
                <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
                  Your Request
                </label>
                <Textarea
                  placeholder="e.g., Review this company policy and identify compliance risks."
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  rows={3}
                  className="text-xs"
                  disabled={isRunning}
                />
              </div>

              <div className="space-y-2">
                <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
                  How they work together
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setMode(m.id)}
                      className={
                        mode === m.id
                          ? "flex flex-col items-center gap-1.5 p-2.5 rounded-[2px] border border-[var(--accent)] bg-[var(--surface)] text-[var(--accent)] text-xs transition-colors"
                          : "flex flex-col items-center gap-1.5 p-2.5 rounded-[2px] border border-[var(--border)] text-muted text-xs hover:border-[var(--border-strong)] transition-colors"
                      }
                    >
                      <m.icon className="h-4 w-4" />
                      <span className="font-semibold">{m.label}</span>
                      <span className="text-[9px] opacity-70">{m.description}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-end">
                <Button
                  onClick={handleRun}
                  isLoading={isRunning}
                  disabled={isRunning || !agents.length || !input.trim()}
                  className="w-full"
                >
                  {isRunning ? (
                    <span className="flex items-center gap-2">
                      <Loader2 className="icon-sm animate-spin" />
                      Running…
                    </span>
                  ) : (
                    <span className="flex items-center gap-2">
                      <Play className="icon-sm mr-2" />
                      Run them together
                    </span>
                  )}
                </Button>
              </div>
            </div>
          </div>
        </Card>

        {/* Chat between agents (Job 3, Phase 2 — Lane F, D7). A separate
            entry, not a team mode: pick exactly two agents and a task,
            then open the testing sandbox with them picked — the chat
            starts there. Nothing on this card touches the team run
            above. */}
        <Card className="p-6">
          <div className="space-y-5">
            <div className="space-y-1">
              <CardTitle className="text-xs font-bold text-foreground uppercase tracking-wider flex items-center gap-2">
                <MessagesSquare className="h-4 w-4 text-[var(--accent)]" />
                Chat between agents
              </CardTitle>
              <CardDescription className="text-[10px]">
                Two of your agents talk a task through, turn by turn, in the testing sandbox.
                Pick the two agents and say what they should talk about.
              </CardDescription>
            </div>

            {agents.length < 2 ? (
              <div className="notice notice-danger" role="alert">
                You need at least two agents to start a chat between agents — make another agent first.
                <div className="mt-2">
                  <Link href="/dashboard/agents" className="font-semibold underline">
                    Make an agent
                  </Link>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
                <div className="space-y-2">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
                    First agent
                  </label>
                  <select
                    className="select w-full text-xs"
                    value={entryAgentAId}
                    onChange={(e) => setEntryAgentAId(e.target.value)}
                  >
                    <option value="">Pick an agent…</option>
                    {agents.map((a) => (
                      <option key={a._id} value={a._id}>
                        {agentOptionLabel(a)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
                    Second agent
                  </label>
                  <select
                    className="select w-full text-xs"
                    value={entryAgentBId}
                    onChange={(e) => setEntryAgentBId(e.target.value)}
                  >
                    <option value="">Pick an agent…</option>
                    {chatSecondAgentOptions(agents, entryAgentAId)
                      .map((a) => (
                        <option key={a._id} value={a._id}>
                          {agentOptionLabel(a)}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="space-y-2 lg:col-span-2">
                  <label className="text-[10px] font-semibold text-muted uppercase tracking-wider">
                    What should they talk about?
                  </label>
                  <Textarea
                    placeholder="e.g. Agree on a refund policy for late deliveries."
                    value={entryTask}
                    onChange={(e) => setEntryTask(e.target.value)}
                    rows={3}
                    className="text-xs"
                    maxLength={8000}
                  />
                </div>

                <div className="lg:col-span-4 space-y-3">
                  {!entryPick.ok && entryAgentAId && entryAgentBId && (
                    <p className="text-[11px] text-[var(--danger)]">{entryPick.error}</p>
                  )}
                  {entryPausedNote && (
                    <p className="text-[11px] text-[var(--danger)]">{entryPausedNote}</p>
                  )}
                  {entryQuotaWarning && (
                    <div className="notice" role="note">{entryQuotaWarning}</div>
                  )}
                  <div className="flex items-end">
                    {entryPick.ok && entryTask.trim() && !entryPausedNote ? (
                      <Link href={entryHref} className="w-full">
                        <Button className="w-full">
                          <span className="flex items-center gap-2">
                            <MessagesSquare className="icon-sm mr-2" />
                            Open the chat in the testing sandbox
                          </span>
                        </Button>
                      </Link>
                    ) : (
                      <Button
                        disabled
                        className="w-full"
                      >
                        <span className="flex items-center gap-2">
                          <MessagesSquare className="icon-sm mr-2" />
                          Open the chat in the testing sandbox
                        </span>
                      </Button>
                    )}
                  </div>
                  <p className="text-[10px] text-muted">
                    Pick two different agents and write the task to open the chat — nothing runs until you press Start there.
                  </p>
                </div>
              </div>
            )}
          </div>
        </Card>

        {runResult && (
          <div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 border-y border-[var(--border)]">
              <div className="px-4 py-3 first:pl-0">
                <div className="text-[10px] font-bold text-muted uppercase tracking-wider mb-1">Status</div>
                <span className="status-line">
                  <span className={`lamp ${statusLampFor(runResult.status, ORCHESTRATE_STATUS_LAMP)}`} />
                  {statusWord(runResult.status)}
                </span>
              </div>
              {[
                { label: "Jobs done", value: runResult.tasksCompleted },
                { label: "Jobs failed", value: runResult.tasksFailed },
                { label: "Messages shared", value: runResult.messagesCreated },
                { label: "Time taken", value: formatDuration(runResult.durationMs) },
              ].map((stat) => (
                <div key={stat.label} className="px-4 py-3 first:pl-0">
                  <div className="text-[10px] font-bold text-muted uppercase tracking-wider mb-1">
                    {stat.label}
                  </div>
                  <div className="font-mono text-lg font-semibold tabular-nums text-[var(--text)]">
                    {stat.value}
                  </div>
                </div>
              ))}
            </div>

            <Card className="p-5">
              <div className="flex items-center justify-between mb-4">
                <CardTitle className="text-xs font-bold text-[var(--text)] uppercase tracking-wider">
                  Final answer
                </CardTitle>
                <span className="status-line">
                  <span className={`lamp ${statusLampFor(runResult.status, ORCHESTRATE_STATUS_LAMP)}`} />
                  {statusWord(runResult.status)}
                </span>
              </div>
              <div className="rounded-[2px] border border-[var(--border)] bg-[var(--surface-2)] p-4 text-[11px] font-mono text-[var(--text)] overflow-x-auto">
                {typeof runResult.output === "string"
                  ? runResult.output
                  : JSON.stringify(runResult.output, null, 2)}
              </div>
            </Card>

            {(runResult.tasks?.length ?? 0) > 0 && (
              <Card className="p-5">
                <div className="flex items-center justify-between mb-4">
                  <CardTitle className="text-xs font-bold text-[var(--text)] uppercase tracking-wider">
                    Jobs
                  </CardTitle>
                  <span className="font-mono text-xs text-muted">{runResult.tasks?.length ?? 0}</span>
                </div>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Job</TableHead>
                        <TableHead>Helper</TableHead>
                        <TableHead className="text-center">Status</TableHead>
                        <TableHead className="text-right">Time taken</TableHead>
                        <TableHead>What went wrong</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(runResult.tasks || []).map((task: OrchestrationTask) => (
                        <TableRow key={task._id || task.id}>
                          <TableCell className="text-[11px] font-medium text-foreground">
                            {task.title}
                          </TableCell>
                          <TableCell className="font-mono text-[11px] text-muted">{agentNameById(task.agentId)}</TableCell>
                          <TableCell className="text-center text-[11px]">
                            <span className="status-line">
                              <span className={`lamp ${statusLampFor(task.status, ORCHESTRATE_STATUS_LAMP)}`} />
                              {statusWord(task.status)}
                            </span>
                          </TableCell>
                          <TableCell className="text-right font-mono text-[11px] tabular-nums text-muted">
                            {formatDuration(task.durationMs)}
                          </TableCell>
                          <TableCell className="text-[11px] text-[var(--danger)]">
                            <div className="max-w-[200px] truncate" title={task.error || undefined}>
                              {task.error || "—"}
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </Card>
            )}

            {/* Team conversation, live: polls /api/runs/:runId/messages
                every 2s while the run is live. Shown only when the run is
                a team run (more than one helper involved) or already has
                messages — a single-agent run with no messages shows no
                team UI at all. */}
            {distinctAgentIds(
              runResult.messages ?? [],
              (runResult.tasks ?? []).map((t) => t.agentId),
            ).length > 1 || (runResult.messages?.length ?? 0) > 0 ? (
              <TeamConversation
                runId={runResult.runId}
                runStatus={runResult.status}
                agents={agents}
                initialMessages={runResult.messages ?? []}
              />
            ) : null}

            {(runResult.events?.length ?? 0) > 0 && (
              <Card className="p-5">
                <div className="flex items-center justify-between mb-4">
                  <CardTitle className="text-xs font-bold text-foreground uppercase tracking-wider">
                    What happened, in order
                  </CardTitle>
                  <Button size="sm" onClick={() => setPolling(!polling)}>
                    {polling ? (
                      <span className="flex items-center gap-2">
                        <Square className="icon-xs mr-1.5" />
                        Stop watching
                      </span>
                    ) : (
                      <span className="flex items-center gap-2">
                        <RefreshCw className="icon-xs mr-1.5" />
                        Watch live
                      </span>
                    )}
                  </Button>
                </div>
                <div className="border-t border-[var(--border)] max-h-[400px] overflow-y-auto">
                  {(runResult.events || []).map((evt: OrchestrationEvent) => (
                    <div
                      key={evt._id || evt.type + evt.createdAt}
                      className="ruled-row flex items-start gap-3 py-2"
                    >
                      <span className="font-mono text-[10px] text-muted mt-0.5 shrink-0">
                        {new Date(evt.createdAt).toLocaleTimeString()}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[10px] font-semibold text-[var(--text)] truncate" title={evt.type}>{eventWords(evt.type)}</span>
                          {evt.agentId && (
                            <span className="font-mono text-[10px] text-muted">
                              {agentNameById(evt.agentId)}
                            </span>
                          )}
                        </div>
                        {!!evt.payload && (
                          <div className="text-[10px] text-muted mt-1 leading-relaxed break-words">
                            {typeof evt.payload === "string"
                              ? (evt.payload as string)
                              : JSON.stringify(evt.payload as Record<string, unknown>)}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </Card>
            )}

          </div>
        )}

        {!runResult && (
          <div className="border-y border-[var(--border)] py-8 text-center">
            <h3 className="font-bold text-[var(--text)] text-sm">No runs yet</h3>
            <p className="text-xs text-muted mt-1 max-w-xs mx-auto">
              Make an agent, then run your helpers together here. You&apos;ll see each job, the messages between them, and the final answer.
            </p>
          </div>
        )}

      </div>
    </DashboardLayout>
  );
}
