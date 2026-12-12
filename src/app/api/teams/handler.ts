/**
 * AgentFlow Teams (AF-015): HTTP handlers for /api/teams.
 *
 * One catch-all route (`[[...path]]/route.ts`) dispatches here by path
 * segment, the same shape the agents routes use. Every handler starts
 * with `requireAuth()` (teams are login-only — a guest gets 401, never
 * team data) and then a membership check from src/lib/teams/members.ts.
 * A team the caller is not in answers 403; a missing/malformed id
 * answers 404; neither leaks a name.
 *
 * Paths:
 *   GET    /api/teams                              — my teams
 *   POST   /api/teams                              — create a team
 *   GET    /api/teams/:id                          — team + members
 *   PATCH  /api/teams/:id                          — rename (owner)
 *   DELETE /api/teams/:id                          — delete (owner)
 *   GET    /api/teams/:id/members                  — list members
 *   POST   /api/teams/:id/members                  — add member (owner)
 *   DELETE /api/teams/:id/members                  — remove member (owner)
 *   GET    /api/teams/:id/agents                   — list team agents
 *   POST   /api/teams/:id/agents                   — share my agent (member)
 *   GET    /api/teams/:id/agents/:agentId          — one team agent
 *   PATCH  /api/teams/:id/agents/:agentId          — edit (owner or creator)
 *   POST   /api/teams/:id/agents/:agentId          — {action:'unshare'} (owner or creator)
 *   DELETE /api/teams/:id/agents/:agentId          — delete agent (owner or creator)
 *   GET    /api/teams/:id/runs                     — list team runs
 *   POST   /api/teams/:id/runs                     — start a team run (member)
 *   GET    /api/teams/:id/runs/:runId              — one team run
 *   POST   /api/teams/:id/chat                     — start a team chat (member)
 *
 * Team agents are personal agents shared in (POST .../agents), not
 * created here: agent creation keeps the agents API's own rules
 * (names, subscription, permissions) in exactly one place. Editing and
 * deleting a team agent live here because the agents API scopes by
 * creator userId and a team owner who did not create the agent could
 * otherwise never manage it.
 */

import { NextRequest, NextResponse } from 'next/server'
import { ObjectId, type Db } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { requireAuth } from '@/lib/auth/session'
import { getClientIp, rateLimit } from '@/lib/rateLimit'
import { MAX_DESCRIPTION_CHARS, MAX_INPUT_CHARS, isTooLong, lengthError } from '@/lib/inputLimits'
import { cleanAgentName, isDuplicateAgentName, isUsableAgentName, normalizeAgentName } from '@/lib/agentName'
import { listTakenNames } from '@/lib/agentNameStore'

import {
  addMember,
  createTeam,
  deleteTeam,
  listMemberships,
  listTeamsForUser,
  removeMember,
  requireTeamMembership,
  requireTeamOwner,
  TeamAccessError,
} from '@/lib/teams/members'
import { startTeamChat, startTeamRun } from '@/lib/teams/runs'
import { planForUser } from '@/lib/billing/plans'
import { checkEntitlement } from '@/lib/billing/entitlements'
import { countTeamSeats, recordUsage } from '@/lib/billing/metering'
import type { SubscriptionLike } from '@/lib/payments'
import {
  TEAM_RUNS_LIMIT,
  publicMember,
  publicTeam,
  publicTeamRun,
  validateTeamDescription,
  validateTeamName,
  type TeamAgentDoc,
  type TeamRun,
} from '@/lib/teams/types'

export const maxDuration = 60

type Ctx = { params: Promise<{ path?: string[] }> }

async function pathSegments(ctx?: unknown): Promise<string[]> {
  const params = (ctx as Ctx | undefined)?.params
  if (!params) return []
  const resolved = await params
  return resolved.path ?? []
}

async function authedUserId(): Promise<string | NextResponse> {
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return auth
  return auth.userId
}

async function readBody(request: NextRequest): Promise<Record<string, unknown> | null> {
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  return body as Record<string, unknown>
}

function badBody(): NextResponse {
  return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
}

function teamErrorResponse(error: unknown): NextResponse {
  if (error instanceof TeamAccessError) {
    return NextResponse.json({ error: error.message }, { status: error.status })
  }
  return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 })
}

async function limitOr429(request: NextRequest, key: string): Promise<NextResponse | null> {
  const rl = await rateLimit(`${key}:${getClientIp(request)}`, { windowMs: 60_000, max: 30 })
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests', retryAfterMs: rl.retryAfterMs }, { status: 429 })
  }
  return null
}

const AGENT_PUBLIC_PROJECTION = { userApiKey: 0, webhookSecret: 0 } as const

function publicAgent(agent: TeamAgentDoc): Record<string, unknown> {
  const copy = { ...(agent as unknown as Record<string, unknown>) }
  delete copy.userApiKey
  delete copy.webhookSecret
  return copy
}

/** The team agent row, or 404 with no name leaked. */
async function loadTeamAgentOr404(db: Db, teamId: string, agentId: string): Promise<TeamAgentDoc> {
  if (!ObjectId.isValid(agentId)) throw new TeamAccessError(404, 'Agent not found.')
  const agent = (await db.collection('agents').findOne({ _id: new ObjectId(agentId) })) as unknown as TeamAgentDoc | null
  if (!agent || agent.teamId !== teamId) throw new TeamAccessError(404, 'Agent not found.')
  return agent
}

/** True when the caller may manage this team agent: team owner, or the agent's creator. */
function canManageAgent(teamOwnerId: string, agent: TeamAgentDoc, callerId: string): boolean {
  return teamOwnerId === callerId || agent.userId === callerId
}

// ── Teams ─────────────────────────────────────────────────────────────

async function listTeams(): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  const teams = await listTeamsForUser(db, userId)
  return NextResponse.json(teams.map(({ team, role }) => publicTeam(team, role)))
}

async function createTeamHandler(request: NextRequest): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const limited = await limitOr429(request, 'teams:create')
  if (limited) return limited
  const body = await readBody(request)
  if (!body) return badBody()
  const checkedName = validateTeamName(body.name)
  if (!checkedName.ok) return NextResponse.json({ error: checkedName.error }, { status: 400 })
  const checkedDescription = validateTeamDescription(body.description)
  if (!checkedDescription.ok) return NextResponse.json({ error: checkedDescription.error }, { status: 400 })
  const db = await getDb()
  const team = await createTeam(db, userId, checkedName.name, checkedDescription.description)
  return NextResponse.json(publicTeam(team, 'owner'), { status: 201 })
}

async function getTeamHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    const { team, membership } = await requireTeamMembership(db, teamId, userId)
    const members = await listMemberships(db, teamId)
    return NextResponse.json({
      team: publicTeam(team, membership.role),
      members: members.map(publicMember),
    })
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function patchTeamHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const body = await readBody(request)
  if (!body) return badBody()
  const db = await getDb()
  try {
    const { team } = await requireTeamOwner(db, teamId, userId)
    const update: Record<string, unknown> = {}
    if (body.name !== undefined) {
      const checked = validateTeamName(body.name)
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 })
      update.name = checked.name
    }
    if (body.description !== undefined) {
      const checked = validateTeamDescription(body.description)
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 })
      update.description = checked.description
    }
    if (Object.keys(update).length === 0) {
      return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 })
    }
    update.updatedAt = new Date()
    await db.collection('teams').updateOne({ _id: new ObjectId(teamId) }, { $set: update })
    return NextResponse.json(
      publicTeam(
        {
          _id: teamId,
          name: (update.name as string) ?? team.name,
          description: (update.description as string) ?? team.description,
          ownerId: team.ownerId,
          createdAt: team.createdAt,
          updatedAt: update.updatedAt as Date,
        },
        'owner',
      ),
    )
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function deleteTeamHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    await requireTeamOwner(db, teamId, userId)
    await deleteTeam(db, teamId)
    return NextResponse.json({ deleted: true })
  } catch (error) {
    return teamErrorResponse(error)
  }
}

// ── Members ───────────────────────────────────────────────────────────

async function listMembersHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    const members = await listMemberships(db, teamId)
    return NextResponse.json(members.map(publicMember))
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function addMemberHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const body = await readBody(request)
  if (!body) return badBody()
  const db = await getDb()
  try {
    await requireTeamOwner(db, teamId, userId)
    const newUserId = body.userId
    if (typeof newUserId !== 'string' || !ObjectId.isValid(newUserId)) {
      return NextResponse.json({ error: 'userId must be a valid user id.' }, { status: 400 })
    }
    if (body.role !== undefined && body.role !== 'member') {
      return NextResponse.json({ error: "Only the 'member' role can be granted." }, { status: 400 })
    }
    // The user must exist — an invite to a nobody is a 404, not a row
    // pointing at an id that will never log in.
    const userRow = await db.collection('users').findOne({ _id: new ObjectId(newUserId) })
    if (!userRow) return NextResponse.json({ error: 'User not found.' }, { status: 404 })
    // AF-020 (merge-3): seat entitlement — the owner's plan caps the
    // seats (Free: 1, just the owner). Judged on the live membership
    // count before the add; a user with no subscription row is read as
    // Free. The seat is metered only once the membership exists.
    const ownerRow = await db.collection('users').findOne({ _id: new ObjectId(userId) })
    const plan = planForUser((ownerRow ?? {}) as SubscriptionLike)
    const seats = await countTeamSeats(db, teamId)
    const decision = checkEntitlement(plan, 'seat', seats)
    if (!decision.allowed) {
      return NextResponse.json({ error: decision.reason }, { status: 403 })
    }
    const membership = await addMember(db, teamId, newUserId, userId)
    recordUsage(db, { userId, teamId, kind: 'seat_add' }).catch(() => undefined)
    return NextResponse.json(publicMember(membership), { status: 201 })
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function removeMemberHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const body = await readBody(request)
  if (!body) return badBody()
  const db = await getDb()
  try {
    await requireTeamOwner(db, teamId, userId)
    const targetId = body.userId
    if (typeof targetId !== 'string' || !ObjectId.isValid(targetId)) {
      return NextResponse.json({ error: 'userId must be a valid user id.' }, { status: 400 })
    }
    const removed = await removeMember(db, teamId, targetId)
    if (!removed) return NextResponse.json({ error: 'That user is not a member of this team.' }, { status: 404 })
    return NextResponse.json({ removed: true })
  } catch (error) {
    return teamErrorResponse(error)
  }
}

// ── Team agents ───────────────────────────────────────────────────────

async function listTeamAgentsHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    const agents = (await db
      .collection('agents')
      .find({ teamId }, { projection: AGENT_PUBLIC_PROJECTION })
      .sort({ createdAt: -1 })
      .toArray()) as unknown as TeamAgentDoc[]
    return NextResponse.json(agents.map(publicAgent))
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function shareAgentHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const body = await readBody(request)
  if (!body) return badBody()
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    const agentId = body.agentId
    if (typeof agentId !== 'string' || !ObjectId.isValid(agentId)) {
      return NextResponse.json({ error: 'agentId must be a valid agent id.' }, { status: 400 })
    }
    // Only the creator can share an agent: a member must never be able
    // to share someone else's personal agent into the team. A missing
    // or foreign agent reads as 404 either way (no leak).
    const agent = (await db.collection('agents').findOne({ _id: new ObjectId(agentId) })) as unknown as TeamAgentDoc | null
    if (!agent || agent.userId !== userId) {
      return NextResponse.json({ error: 'Agent not found.' }, { status: 404 })
    }
    if (agent.teamId && agent.teamId !== teamId) {
      return NextResponse.json({ error: 'That agent already belongs to another team.' }, { status: 409 })
    }
    if (agent.teamId === teamId) {
      return NextResponse.json({ error: 'That agent is already in this team.' }, { status: 409 })
    }
    await db.collection('agents').updateOne({ _id: new ObjectId(agentId) }, { $set: { teamId } })
    const shared = (await db
      .collection('agents')
      .findOne({ _id: new ObjectId(agentId) }, { projection: AGENT_PUBLIC_PROJECTION })) as unknown as TeamAgentDoc
    return NextResponse.json(publicAgent(shared), { status: 200 })
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function getTeamAgentHandler(request: NextRequest, teamId: string, agentId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    const agent = await loadTeamAgentOr404(db, teamId, agentId)
    return NextResponse.json(publicAgent(agent))
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function patchTeamAgentHandler(request: NextRequest, teamId: string, agentId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const body = await readBody(request)
  if (!body) return badBody()
  const db = await getDb()
  try {
    const { team } = await requireTeamMembership(db, teamId, userId)
    const agent = await loadTeamAgentOr404(db, teamId, agentId)
    if (!canManageAgent(team.ownerId, agent, userId)) {
      return NextResponse.json({ error: 'Only the team owner or the agent creator can edit this agent.' }, { status: 403 })
    }
    const update: Record<string, unknown> = {}
    if (body.name !== undefined) {
      const cleaned = cleanAgentName(body.name)
      if (!cleaned || !isUsableAgentName(cleaned)) {
        return NextResponse.json({ error: 'Agent names must contain letters or numbers.' }, { status: 400 })
      }
      const taken = await listTakenNames(db, agent.userId, agentId)
      if (taken.some((existing) => isDuplicateAgentName(existing, cleaned))) {
        return NextResponse.json({ error: `The creator already has an agent named "${cleaned}". Choose a different name.` }, { status: 409 })
      }
      update.name = cleaned
      update.nameNormalized = normalizeAgentName(cleaned)
    }
    if (body.description !== undefined) {
      if (isTooLong(body.description, MAX_DESCRIPTION_CHARS)) {
        const err = lengthError('description', MAX_DESCRIPTION_CHARS)
        return NextResponse.json({ error: err.error }, { status: err.status })
      }
      update.description = typeof body.description === 'string' ? body.description.trim() : ''
    }
    if (body.status !== undefined) {
      if (body.status !== 'draft' && body.status !== 'active' && body.status !== 'paused') {
        return NextResponse.json({ error: "status must be 'draft', 'active', or 'paused'." }, { status: 400 })
      }
      update.status = body.status
    }
    if (Object.keys(update).length === 0) {
      return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 })
    }
    update.updatedAt = new Date()
    await db.collection('agents').updateOne({ _id: new ObjectId(agentId) }, { $set: update })
    const fresh = (await db
      .collection('agents')
      .findOne({ _id: new ObjectId(agentId) }, { projection: AGENT_PUBLIC_PROJECTION })) as unknown as TeamAgentDoc
    return NextResponse.json(publicAgent(fresh))
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function unshareAgentHandler(request: NextRequest, teamId: string, agentId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    const { team } = await requireTeamMembership(db, teamId, userId)
    const agent = await loadTeamAgentOr404(db, teamId, agentId)
    if (!canManageAgent(team.ownerId, agent, userId)) {
      return NextResponse.json({ error: 'Only the team owner or the agent creator can remove this agent from the team.' }, { status: 403 })
    }
    await db.collection('agents').updateOne({ _id: new ObjectId(agentId) }, { $unset: { teamId: '' } })
    return NextResponse.json({ unshared: true })
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function deleteTeamAgentHandler(request: NextRequest, teamId: string, agentId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    const { team } = await requireTeamMembership(db, teamId, userId)
    const agent = await loadTeamAgentOr404(db, teamId, agentId)
    if (!canManageAgent(team.ownerId, agent, userId)) {
      return NextResponse.json({ error: 'Only the team owner or the agent creator can delete this agent.' }, { status: 403 })
    }
    await db.collection('agents').deleteOne({ _id: new ObjectId(agentId) })
    return NextResponse.json({ deleted: true })
  } catch (error) {
    return teamErrorResponse(error)
  }
}

// ── Team runs + chat ──────────────────────────────────────────────────

async function listTeamRunsHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    const runs = (await db
      .collection('team_runs')
      .find({ teamId })
      .sort({ createdAt: -1 })
      .limit(TEAM_RUNS_LIMIT)
      .toArray()) as unknown as TeamRun[]
    return NextResponse.json(runs.map(publicTeamRun))
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function getTeamRunHandler(request: NextRequest, teamId: string, runId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    if (!ObjectId.isValid(runId)) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
    const run = (await db.collection('team_runs').findOne({ _id: new ObjectId(runId), teamId })) as unknown as TeamRun | null
    if (!run) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
    return NextResponse.json(publicTeamRun(run))
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function startTeamRunHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const limited = await limitOr429(request, 'teams:runs')
  if (limited) return limited
  const body = await readBody(request)
  if (!body) return badBody()
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    const agentId = body.agentId
    if (typeof agentId !== 'string' || !ObjectId.isValid(agentId)) {
      return NextResponse.json({ error: 'agentId must be a valid agent id.' }, { status: 400 })
    }
    const input = body.input
    if (typeof input !== 'string' || !input.trim()) {
      return NextResponse.json({ error: 'input is required.' }, { status: 400 })
    }
    if (isTooLong(input, MAX_INPUT_CHARS)) {
      const err = lengthError('input', MAX_INPUT_CHARS)
      return NextResponse.json({ error: err.error }, { status: err.status })
    }
    const started = await startTeamRun(db, { teamId, agentId, input: input.trim(), startedBy: userId })
    return NextResponse.json(
      { teamRun: publicTeamRun(started.teamRun), output: started.output, ok: started.ok, ...(started.error ? { error: started.error } : {}) },
      { status: 201 },
    )
  } catch (error) {
    return teamErrorResponse(error)
  }
}

async function startTeamChatHandler(request: NextRequest, teamId: string): Promise<NextResponse> {
  const userId = await authedUserId()
  if (userId instanceof NextResponse) return userId
  const limited = await limitOr429(request, 'teams:chat')
  if (limited) return limited
  const body = await readBody(request)
  if (!body) return badBody()
  const db = await getDb()
  try {
    await requireTeamMembership(db, teamId, userId)
    const agentId = body.agentId
    const secondAgentId = body.secondAgentId
    if (typeof agentId !== 'string' || !ObjectId.isValid(agentId) || typeof secondAgentId !== 'string' || !ObjectId.isValid(secondAgentId)) {
      return NextResponse.json({ error: 'agentId and secondAgentId must be valid agent ids.' }, { status: 400 })
    }
    const task = body.task
    if (typeof task !== 'string' || !task.trim()) {
      return NextResponse.json({ error: 'task is required.' }, { status: 400 })
    }
    if (isTooLong(task, MAX_INPUT_CHARS)) {
      const err = lengthError('task', MAX_INPUT_CHARS)
      return NextResponse.json({ error: err.error }, { status: err.status })
    }
    const started = await startTeamChat(db, { teamId, agentId, secondAgentId, task: task.trim(), startedBy: userId })
    return NextResponse.json(
      {
        teamRun: publicTeamRun(started.teamRun),
        status: started.status,
        finalText: started.finalText,
        exchanges: started.exchanges,
        transcript: started.transcript,
        ...(started.note ? { note: started.note } : {}),
      },
      { status: 201 },
    )
  } catch (error) {
    return teamErrorResponse(error)
  }
}

// ── Dispatch ──────────────────────────────────────────────────────────

export async function GET(request: NextRequest, ctx?: unknown): Promise<NextResponse> {
  const path = await pathSegments(ctx)
  try {
    if (path.length === 0) return listTeams()
    if (path.length === 1) return getTeamHandler(request, path[0])
    if (path.length === 2 && path[1] === 'members') return listMembersHandler(request, path[0])
    if (path.length === 2 && path[1] === 'agents') return listTeamAgentsHandler(request, path[0])
    if (path.length === 3 && path[1] === 'agents') return getTeamAgentHandler(request, path[0], path[2])
    if (path.length === 2 && path[1] === 'runs') return listTeamRunsHandler(request, path[0])
    if (path.length === 3 && path[1] === 'runs') return getTeamRunHandler(request, path[0], path[2])
  } catch (error) {
    return teamErrorResponse(error)
  }
  return NextResponse.json({ error: 'Not found' }, { status: 404 })
}

export async function POST(request: NextRequest, ctx?: unknown): Promise<NextResponse> {
  const path = await pathSegments(ctx)
  try {
    if (path.length === 0) return createTeamHandler(request)
    if (path.length === 2 && path[1] === 'members') return addMemberHandler(request, path[0])
    if (path.length === 2 && path[1] === 'agents') return shareAgentHandler(request, path[0])
    if (path.length === 3 && path[1] === 'agents') {
      const body = await readBody(request)
      if (!body) return badBody()
      if (body.action === 'unshare') return unshareAgentHandler(request, path[0], path[2])
      return NextResponse.json({ error: "Unknown action. Only 'unshare' is supported here." }, { status: 400 })
    }
    if (path.length === 2 && path[1] === 'runs') return startTeamRunHandler(request, path[0])
    if (path.length === 2 && path[1] === 'chat') return startTeamChatHandler(request, path[0])
  } catch (error) {
    return teamErrorResponse(error)
  }
  return NextResponse.json({ error: 'Not found' }, { status: 404 })
}

export async function PATCH(request: NextRequest, ctx?: unknown): Promise<NextResponse> {
  const path = await pathSegments(ctx)
  try {
    if (path.length === 1) return patchTeamHandler(request, path[0])
    if (path.length === 3 && path[1] === 'agents') return patchTeamAgentHandler(request, path[0], path[2])
  } catch (error) {
    return teamErrorResponse(error)
  }
  return NextResponse.json({ error: 'Not found' }, { status: 404 })
}

export async function DELETE(request: NextRequest, ctx?: unknown): Promise<NextResponse> {
  const path = await pathSegments(ctx)
  try {
    if (path.length === 1) return deleteTeamHandler(request, path[0])
    if (path.length === 2 && path[1] === 'members') return removeMemberHandler(request, path[0])
    if (path.length === 3 && path[1] === 'agents') return deleteTeamAgentHandler(request, path[0], path[2])
  } catch (error) {
    return teamErrorResponse(error)
  }
  return NextResponse.json({ error: 'Not found' }, { status: 404 })
}
