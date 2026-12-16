/**
 * AgentFlow Teams (AF-015): teams of users who share agents.
 *
 * A team is a workspace: an owner, members, agents shared into it, and
 * runs/chats started by its members. This is NOT the orchestrator's
 * multi-agent "team" (several agents working one job — see
 * src/lib/orchestration/teamTypes.ts, which has no team object at all).
 * Here the team is users, and the agents are the team's shared agents.
 *
 * Storage (all in the same `agentflow` database):
 * - `teams`: one row per team (name, owner, timestamps).
 * - `team_memberships`: one row per (team, user) — the owner holds a
 *   row with role 'owner'. Membership is a collection, not an embedded
 *   array, so "which teams is this user in" is one indexed lookup and
 *   adding/removing a member never rewrites the team row.
 * - `agents.teamId`: a personal agent shared into a team carries the
 *   team's id. An agent belongs to at most one team at a time; unsharing
 *   clears the field and the agent is personal again. The `Agent` type
 *   in src/lib/mongo/agent.ts is untouched by this lane (read-only) —
 *   the team link is carried by `TeamAgentDoc` here.
 * - `team_runs`: one row per team run / team chat, written by
 *   src/lib/teams/runs.ts. The underlying `workflow_runs` row (owned by
 *   the agent owner for runs, by the starter for chats) stays the
 *   engine's record; this row is the team-visible one: who started it,
 *   which agent ran, what happened.
 *
 * No key material is ever stored here: team runs carry the same
 * scrubbed steps the engine already stores (toStoredSteps), and the
 * chat transcript carries agent text only.
 */

import type { Agent } from '@/lib/mongo/agent'
import type { StoredStep } from '@/lib/mongo/workflowRun'
import type { TeamTranscriptEntry } from '@/lib/orchestration/teamTypes'

export type TeamRole = 'owner' | 'member'

export type Team = {
  _id: string
  name: string
  description?: string
  ownerId: string
  createdAt: Date
  updatedAt?: Date
}

export type TeamMembership = {
  _id: string
  teamId: string
  userId: string
  role: TeamRole
  addedAt: Date
  addedBy?: string
}

export type TeamRunKind = 'run' | 'chat'

export type TeamRunStatus = 'success' | 'failed' | 'completed' | 'cancelled' | 'cap-exceeded' | 'budget-exceeded'

export type TeamRun = {
  _id: string
  teamId: string
  /** 'run' = one team agent executed; 'chat' = two team agents chatted. */
  kind: TeamRunKind
  agentId: string
  agentName: string
  /** Second agent in a chat; absent on a single-agent run. */
  secondAgentId?: string
  secondAgentName?: string
  /** The member who started it — never the agent owner by default. */
  startedBy: string
  input: string
  /** The engine's workflow_runs row id, when the engine returned one. */
  runId?: string
  /** Plain-words output (run answer / chat final text). */
  output?: string
  status: TeamRunStatus
  /** Scrubbed per-step results (run) — steps carry askedAgent links. */
  steps?: StoredStep[]
  /** The chat transcript (chat) — visible to the whole team. */
  transcript?: TeamTranscriptEntry[]
  /** Plain-words note when the run/chat did not complete. */
  note?: string
  createdAt: Date
  finishedAt?: Date
}

/** An agent document with the team link this lane adds (see header). */
export type TeamAgentDoc = Agent & {
  /** The team this agent is shared into; absent = personal agent. */
  teamId?: string | null
}

export const MAX_TEAM_NAME_CHARS = 120
export const MAX_TEAM_DESCRIPTION_CHARS = 2_000
/** Team runs listed per request (matches the agents-runs RECENT_LIMIT). */
export const TEAM_RUNS_LIMIT = 50

/** Validate a team name the way the agents handler validates agent names:
 *  present, letters or numbers, within the length bound. */
export function validateTeamName(name: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, error: 'Team name is required.' }
  }
  const trimmed = name.trim()
  if (trimmed.length > MAX_TEAM_NAME_CHARS) {
    return { ok: false, error: `Team name must be ${MAX_TEAM_NAME_CHARS} characters or fewer.` }
  }
  if (!/[A-Za-z0-9]/.test(trimmed)) {
    return { ok: false, error: 'Team names must contain letters or numbers.' }
  }
  return { ok: true, name: trimmed }
}

export function validateTeamDescription(
  description: unknown,
): { ok: true; description: string } | { ok: false; error: string } {
  if (description === undefined || description === null) return { ok: true, description: '' }
  if (typeof description !== 'string') {
    return { ok: false, error: 'description must be a string.' }
  }
  if (description.length > MAX_TEAM_DESCRIPTION_CHARS) {
    return { ok: false, error: `description must be ${MAX_TEAM_DESCRIPTION_CHARS} characters or fewer.` }
  }
  return { ok: true, description: description.trim() }
}

/** What a member sees for a team: no internal fields, no member user rows. */
export function publicTeam(team: Team, role: TeamRole): Record<string, unknown> {
  return {
    _id: String(team._id),
    name: team.name,
    ...(team.description ? { description: team.description } : {}),
    ownerId: team.ownerId,
    role,
    createdAt: team.createdAt,
    ...(team.updatedAt ? { updatedAt: team.updatedAt } : {}),
  }
}

export function publicMember(membership: TeamMembership): Record<string, unknown> {
  return {
    userId: membership.userId,
    role: membership.role,
    addedAt: membership.addedAt,
  }
}

/** A team run as the API returns it. Steps/transcript are already scrubbed
 *  at write time (toStoredSteps / agent text only); nothing is stripped
 *  here beyond the internal team link, which is the id itself. */
export function publicTeamRun(run: TeamRun): Record<string, unknown> {
  return {
    _id: String(run._id),
    teamId: run.teamId,
    kind: run.kind,
    agentId: run.agentId,
    agentName: run.agentName,
    ...(run.secondAgentId ? { secondAgentId: run.secondAgentId } : {}),
    ...(run.secondAgentName ? { secondAgentName: run.secondAgentName } : {}),
    startedBy: run.startedBy,
    input: run.input,
    ...(run.runId ? { runId: run.runId } : {}),
    ...(run.output !== undefined ? { output: run.output } : {}),
    status: run.status,
    ...(run.steps ? { steps: run.steps } : {}),
    ...(run.transcript ? { transcript: run.transcript } : {}),
    ...(run.note ? { note: run.note } : {}),
    createdAt: run.createdAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
  }
}
