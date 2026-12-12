"use client";

import * as React from "react";
import { useParams } from "next/navigation";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Button } from "@/components/ui/Button";

type Member = { userId: string; role: "owner" | "member"; addedAt: string };
type TeamAgent = { _id: string; name: string; description?: string; userId: string; status?: string };
type TeamRun = {
  _id: string;
  kind: "run" | "chat";
  agentName: string;
  secondAgentName?: string;
  startedBy: string;
  input: string;
  output?: string;
  status: string;
  transcript?: Array<{ fromName: string; text: string }>;
  steps?: Array<{ name: string; status: string; summary: string; askedAgent?: { agentName: string; runId: string } }>;
  createdAt: string;
};

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, { credentials: "include", ...init });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error ?? "Request failed.");
  return body;
}

export default function TeamDetailPage() {
  const params = useParams();
  const teamId = String(params.teamId ?? "");
  const [team, setTeam] = React.useState<{ name: string; role: string } | null>(null);
  const [members, setMembers] = React.useState<Member[]>([]);
  const [agents, setAgents] = React.useState<TeamAgent[]>([]);
  const [runs, setRuns] = React.useState<TeamRun[]>([]);
  const [error, setError] = React.useState("");
  const [newMemberId, setNewMemberId] = React.useState("");
  const [chatTask, setChatTask] = React.useState("");
  const [chatAgents, setChatAgents] = React.useState<[string, string]>(["", ""]);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(() => {
    if (!teamId) return;
    api(`/api/teams/${teamId}`)
      .then((body) => {
        setTeam(body.team);
        setMembers(body.members);
      })
      .catch((err: Error) => setError(err.message));
    api(`/api/teams/${teamId}/agents`)
      .then((body) => setAgents(body))
      .catch(() => undefined);
    api(`/api/teams/${teamId}/runs`)
      .then((body) => setRuns(body))
      .catch(() => undefined);
  }, [teamId]);

  React.useEffect(() => {
    load();
  }, [load]);

  async function addMember(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    try {
      await api(`/api/teams/${teamId}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: newMemberId.trim() }),
      });
      setNewMemberId("");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add the member.");
    }
  }

  async function startChat(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await api(`/api/teams/${teamId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: chatAgents[0], secondAgentId: chatAgents[1], task: chatTask }),
      });
      setChatTask("");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the chat.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-3xl px-4 py-8">
        <h1 className="text-2xl font-semibold">{team ? team.name : "Loading team…"}</h1>
        {team ? <p className="mt-1 text-sm text-gray-500">You are the {team.role} of this team.</p> : null}
        {error ? <p className="mt-4 text-sm text-red-600">{error}</p> : null}

        <h2 className="mt-8 font-medium">Members</h2>
        <ul className="mt-2 space-y-1 text-sm">
          {members.map((member) => (
            <li key={member.userId} className="rounded border px-3 py-2">
              {member.userId} <span className="text-gray-500">— {member.role}</span>
            </li>
          ))}
        </ul>
        {team?.role === "owner" ? (
          <form onSubmit={addMember} className="mt-3 flex gap-2">
            <input
              value={newMemberId}
              onChange={(event) => setNewMemberId(event.target.value)}
              placeholder="User id to add"
              className="flex-1 rounded-sm border px-3 py-2"
            />
            <Button type="submit" disabled={!newMemberId.trim()}>
              Add member
            </Button>
          </form>
        ) : null}

        <h2 className="mt-8 font-medium">Team agents</h2>
        {agents.length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">
            No agents shared into this team yet. Share one of your own agents from the API, or
            from the agent page.
          </p>
        ) : (
          <ul className="mt-2 space-y-1 text-sm">
            {agents.map((agent) => (
              <li key={agent._id} className="rounded border px-3 py-2">
                <span className="font-medium">{agent.name}</span>
                {agent.status ? <span className="ml-2 text-gray-500">{agent.status}</span> : null}
                {agent.description ? <span className="block text-gray-500">{agent.description}</span> : null}
              </li>
            ))}
          </ul>
        )}

        {agents.length >= 2 ? (
          <form onSubmit={startChat} className="mt-6 rounded-md border p-4">
            <h2 className="font-medium">Team chat — two agents, one task</h2>
            <div className="mt-3 flex gap-2">
              <select
                value={chatAgents[0]}
                onChange={(event) => setChatAgents([event.target.value, chatAgents[1]])}
                className="flex-1 rounded-sm border px-3 py-2"
              >
                <option value="">First agent…</option>
                {agents.map((agent) => (
                  <option key={agent._id} value={agent._id}>
                    {agent.name}
                  </option>
                ))}
              </select>
              <select
                value={chatAgents[1]}
                onChange={(event) => setChatAgents([chatAgents[0], event.target.value])}
                className="flex-1 rounded-sm border px-3 py-2"
              >
                <option value="">Second agent…</option>
                {agents.map((agent) => (
                  <option key={agent._id} value={agent._id}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </div>
            <input
              value={chatTask}
              onChange={(event) => setChatTask(event.target.value)}
              placeholder="What should the two agents work on?"
              className="mt-2 w-full rounded-sm border px-3 py-2"
            />
            <Button type="submit" disabled={busy || !chatAgents[0] || !chatAgents[1] || !chatTask.trim()} className="mt-3">
              {busy ? "Chatting…" : "Start chat"}
            </Button>
          </form>
        ) : null}

        <h2 className="mt-8 font-medium">Team runs</h2>
        {runs.length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">No team runs yet.</p>
        ) : (
          <ul className="mt-2 space-y-3">
            {runs.map((run) => (
              <li key={run._id} className="rounded border px-3 py-2 text-sm">
                <span className="font-medium">
                  {run.kind === "chat" ? `Chat: ${run.agentName} + ${run.secondAgentName ?? ""}` : `Run: ${run.agentName}`}
                </span>
                <span className="ml-2 text-gray-500">{run.status}</span>
                <span className="block text-gray-500">Started by {run.startedBy}</span>
                <span className="block">{run.input}</span>
                {run.output ? <span className="block">{run.output}</span> : null}
                {run.transcript
                  ? run.transcript.map((entry, i) => (
                      <span key={i} className="block">
                        <strong>{entry.fromName}:</strong> {entry.text}
                      </span>
                    ))
                  : null}
                {run.steps
                  ? run.steps
                      .filter((step) => step.askedAgent)
                      .map((step, i) => (
                        <span key={i} className="block text-gray-500">
                          Asked {step.askedAgent?.agentName} — run {step.askedAgent?.runId}
                        </span>
                      ))
                  : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </DashboardLayout>
  );
}
