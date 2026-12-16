/**
 * AgentFlow Teams (AF-015): membership storage + authorization.
 *
 * Every team route goes through here: load the team, load the caller's
 * membership row, and only then touch team data. A caller with no
 * membership row gets nothing — never the team, never its agents, never
 * its runs. Unknown ids and non-member ids both read as "not found" to
 * the caller in different ways on purpose: a malformed id is a 404
 * (there is nothing to find); a real team the caller is not in is a 403
 * (it exists, they may not see it). Neither answer leaks a name.
 *
 * Membership lives in `team_memberships` (one row per team+user — see
 * types.ts for why it is a collection, not an embedded array).
 */

import { ObjectId, type Db } from 'mongodb'

import type { Team, TeamMembership, TeamRole } from './types'

/** Plain-words error carrying the HTTP status the handler answers with. */
export class TeamAccessError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function notFound(): TeamAccessError {
  return new TeamAccessError(404, 'Team not found.')
}

function forbidden(): TeamAccessError {
  return new TeamAccessError(403, 'You are not a member of this team.')
}

export function isValidTeamId(teamId: unknown): teamId is string {
  return typeof teamId === 'string' && ObjectId.isValid(teamId)
}

/** Load the team row, or 404. Never returns a team the caller may not see
 *  on its own — callers must follow with a membership check. */
export async function getTeam(db: Db, teamId: string): Promise<Team> {
  if (!isValidTeamId(teamId)) throw notFound()
  const team = (await db.collection('teams').findOne({ _id: new ObjectId(teamId) })) as unknown as Team | null
  if (!team) throw notFound()
  return team
}

export async function getMembership(db: Db, teamId: string, userId: string): Promise<TeamMembership | null> {
  if (!isValidTeamId(teamId)) return null
  const row = (await db
    .collection('team_memberships')
    .findOne({ teamId, userId })) as unknown as TeamMembership | null
  return row ?? null
}

/**
 * The team + the caller's membership, or a throw: 404 for a missing /
 * malformed id, 403 for a real team the caller is not in. Use this at
 * the top of every team-scoped handler.
 */
export async function requireTeamMembership(
  db: Db,
  teamId: string,
  userId: string,
): Promise<{ team: Team; membership: TeamMembership }> {
  const team = await getTeam(db, teamId)
  const membership = await getMembership(db, teamId, userId)
  if (!membership) throw forbidden()
  return { team, membership }
}

/** Same as requireTeamMembership, plus the caller must be the owner. */
export async function requireTeamOwner(
  db: Db,
  teamId: string,
  userId: string,
): Promise<{ team: Team; membership: TeamMembership }> {
  const { team, membership } = await requireTeamMembership(db, teamId, userId)
  if (membership.role !== 'owner') {
    throw new TeamAccessError(403, 'Only the team owner can do this.')
  }
  return { team, membership }
}

/** All membership rows for a team, oldest first. */
export async function listMemberships(db: Db, teamId: string): Promise<TeamMembership[]> {
  const rows = (await db
    .collection('team_memberships')
    .find({ teamId })
    .sort({ addedAt: 1 })
    .toArray()) as unknown as TeamMembership[]
  return rows
}

/** Team ids the user belongs to (any role), from the membership rows. */
export async function listTeamIdsForUser(db: Db, userId: string): Promise<string[]> {
  const rows = (await db
    .collection('team_memberships')
    .find({ userId })
    .toArray()) as unknown as TeamMembership[]
  return rows.map((row) => row.teamId)
}

/** Teams the user belongs to, with the caller's role on each. */
export async function listTeamsForUser(db: Db, userId: string): Promise<Array<{ team: Team; role: TeamRole }>> {
  const memberships = (await db
    .collection('team_memberships')
    .find({ userId })
    .toArray()) as unknown as TeamMembership[]
  if (memberships.length === 0) return []
  const ids = memberships.map((m) => new ObjectId(m.teamId))
  const teams = (await db
    .collection('teams')
    .find({ _id: { $in: ids } })
    .sort({ createdAt: -1 })
    .toArray()) as unknown as Team[]
  const byId = new Map(teams.map((team) => [String(team._id), team]))
  const out: Array<{ team: Team; role: TeamRole }> = []
  for (const membership of memberships) {
    const team = byId.get(membership.teamId)
    if (team) out.push({ team, role: membership.role })
  }
  return out
}

/** Create a team + the creator's owner membership row. Both writes happen
 *  here so no caller can create a team without an owner row. */
export async function createTeam(
  db: Db,
  ownerId: string,
  name: string,
  description: string,
): Promise<Team> {
  const now = new Date()
  const inserted = await db.collection('teams').insertOne({
    name,
    description,
    ownerId,
    createdAt: now,
    updatedAt: now,
  })
  await db.collection('team_memberships').insertOne({
    teamId: String(inserted.insertedId),
    userId: ownerId,
    role: 'owner' as TeamRole,
    addedAt: now,
    addedBy: ownerId,
  })
  return {
    _id: String(inserted.insertedId),
    name,
    description,
    ownerId,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Add a member. The caller must already be the owner (checked by the
 * handler). Only the 'member' role can be granted here — a second owner
 * is not a thing this lane creates; ownership moves only by deleting
 * the team. Returns the new row, or throws 409 when already a member.
 */
export async function addMember(
  db: Db,
  teamId: string,
  userId: string,
  addedBy: string,
): Promise<TeamMembership> {
  const existing = await getMembership(db, teamId, userId)
  if (existing) {
    throw new TeamAccessError(409, 'That user is already a member of this team.')
  }
  const now = new Date()
  const inserted = await db.collection('team_memberships').insertOne({
    teamId,
    userId,
    role: 'member' as TeamRole,
    addedAt: now,
    addedBy,
  })
  return {
    _id: String(inserted.insertedId),
    teamId,
    userId,
    role: 'member',
    addedAt: now,
    addedBy,
  }
}

/**
 * Remove a member. The owner row is never removed this way — the owner
 * leaves by deleting the team. Returns false when the user was not a
 * member at all.
 */
export async function removeMember(db: Db, teamId: string, userId: string): Promise<boolean> {
  const membership = await getMembership(db, teamId, userId)
  if (!membership) return false
  if (membership.role === 'owner') {
    throw new TeamAccessError(400, 'The team owner cannot be removed. Delete the team instead.')
  }
  await db.collection('team_memberships').deleteOne({ teamId, userId })
  return true
}

/**
 * Delete a team and everything that only exists because of it: the team
 * row, all membership rows. Team agents are NOT deleted — they are
 * unshared (teamId cleared) and stay personal agents of their creators.
 * Runs stay: they are the team's history, and the team row is gone, so
 * they are unreachable through the API afterwards.
 */
export async function deleteTeam(db: Db, teamId: string): Promise<void> {
  const agents = (await db
    .collection('agents')
    .find({ teamId })
    .toArray()) as unknown as Array<{ _id: ObjectId }>
  // The phase-3 fake DB has no updateMany; one updateOne per agent works
  // against real Mongo too.
  for (const agent of agents) {
    await db
      .collection('agents')
      .updateOne({ _id: agent._id }, { $unset: { teamId: '' } })
      .catch(() => undefined)
  }
  await db.collection('team_memberships').deleteMany({ teamId })
  await db.collection('teams').deleteOne({ _id: new ObjectId(teamId) })
}
