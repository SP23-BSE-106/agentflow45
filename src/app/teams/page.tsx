"use client";

import * as React from "react";
import Link from "next/link";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Button } from "@/components/ui/Button";

type TeamSummary = {
  _id: string;
  name: string;
  description?: string;
  ownerId: string;
  role: "owner" | "member";
  createdAt: string;
};

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, { credentials: "include", ...init });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error ?? "Request failed.");
  return body;
}

export default function TeamsPage() {
  const [teams, setTeams] = React.useState<TeamSummary[] | null>(null);
  const [error, setError] = React.useState("");
  const [name, setName] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [creating, setCreating] = React.useState(false);

  const load = React.useCallback(() => {
    api("/api/teams")
      .then((body) => setTeams(body))
      .catch((err: Error) => setError(err.message));
  }, []);

  React.useEffect(() => {
    load();
  }, [load]);

  async function createTeam(event: React.FormEvent) {
    event.preventDefault();
    // The button stays enabled so a tap always answers (m2 fix): an empty
    // name is refused here with an inline message, never a dead tap.
    if (!name.trim()) {
      setError("Give the team a name first.");
      return;
    }
    setError("");
    setCreating(true);
    try {
      await api("/api/teams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, description: description || undefined }),
      });
      setName("");
      setDescription("");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the team.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-3xl px-4 py-8">
        <h1 className="font-h1">Teams</h1>
        <p className="mt-1 text-sm text-[var(--muted)]">
          Share agents with people on your team. Members can view and run team agents; only the
          owner or the agent&apos;s creator can edit or delete them.
        </p>

        <form onSubmit={createTeam} className="bg-[var(--surface)] mt-6 rounded-md border p-4">
          <h2 className="font-medium">Create a team</h2>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Team name"
            className="input mt-3 w-full"
            maxLength={120}
          />
          <input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What is this team for? (optional)"
            className="input mt-2 w-full"
            maxLength={2000}
          />
          <Button type="submit" disabled={creating} className="mt-3">
            {creating ? "Creating…" : "Create team"}
          </Button>
        </form>

        {error ? <p className="mt-4 text-sm text-[var(--danger)]" role="alert">{error}</p> : null}

        <div className="mt-6 space-y-3">
          {teams === null ? (
            <p className="text-sm text-[var(--muted)]">Loading teams…</p>
          ) : teams.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">
              You are not in any team yet. Create one above, or ask a team owner to add you.
            </p>
          ) : (
            teams.map((team) => (
              <Link
                key={team._id}
                href={`/teams/${team._id}`}
                className="bg-[var(--surface)] block rounded-md border p-4 hover:border-[var(--border-strong)]"
              >
                <span className="font-medium">{team.name}</span>
                <span className="bg-[var(--surface-2)] ml-2 rounded-sm px-2 py-0.5 text-xs text-[var(--muted)]">
                  {team.role}
                </span>
                {team.description ? (
                  <span className="mt-1 block text-sm text-[var(--muted)]">{team.description}</span>
                ) : null}
              </Link>
            ))
          )}
        </div>
      </div>
    </DashboardLayout>
  );
}
