/**
 * Team billing ownership (AF-020).
 *
 * Teams are AF-015's store (`src/lib/teams/`), which HAS landed in
 * this tree — read, never edited, by this lane. The model:
 *
 * - `teams`: one row per team, `{ _id, name, ownerId, createdAt }`.
 *   The owner is the `ownerId` field on the team row itself.
 * - `team_memberships`: one row per (team, user), `{ teamId, userId,
 *   role }`, teamId stored as a string; the owner holds a row with
 *   role 'owner'. Seat counts come from this collection (see
 *   countTeamSeats in metering.ts).
 *
 * Team billing is visible to the team owner only — a member who is not
 * the owner gets a 403, and a caller who names a team that does not
 * exist gets a 404, never another team's numbers. The lookup below
 * mirrors `getTeam` in src/lib/teams/members.ts (same ObjectId
 * lookup, same `teams` row); it is kept local so billing does not
 * depend on a sibling lane's in-flight edits — the merge lane may
 * consolidate it onto `getTeam`.
 */
import type { Db } from 'mongodb'
import { ObjectId } from 'mongodb'

export type TeamRow = {
  _id: ObjectId | string
  ownerId?: string | null
  name?: string
}

/** The owner user id of a team, or null when the team does not exist (yet). */
export async function resolveTeamOwner(db: Db, teamId: string): Promise<string | null> {
  if (!ObjectId.isValid(teamId)) return null
  const team = await db
    .collection<TeamRow>('teams')
    .findOne({ _id: new ObjectId(teamId) })
    .catch(() => null)
  if (!team || typeof team.ownerId !== 'string' || !team.ownerId) return null
  return team.ownerId
}

/** True exactly when the caller owns the team. */
export async function isTeamOwner(db: Db, teamId: string, userId: string): Promise<boolean> {
  const ownerId = await resolveTeamOwner(db, teamId)
  return ownerId !== null && ownerId === userId
}
