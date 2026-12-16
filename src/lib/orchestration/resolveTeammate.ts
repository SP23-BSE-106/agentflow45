/**
 * Teammate resolution for ask-a-teammate (multi-agent team, Lane B).
 *
 * The same ownership rule as `resolveNodes` (orchestrator.ts:1268,
 * resolveNodes.ts): a reference to an agent that does not exist or is not
 * the caller's throws an honest error — it never silently falls back to
 * another agent. A reference is resolved in this order:
 *   1. agent id — an exact ObjectId match;
 *   2. role — the first agent with that role;
 *   3. name — exact match first, then case-insensitive.
 */

import { ObjectId, type Db } from 'mongodb'
import type { Agent, AgentRole } from '@/lib/mongo/agent'
import { getDb } from '@/lib/mongo/mongo'
import type { AgentKey } from '@/lib/llm'

const AGENT_ROLES: AgentRole[] = [
  'supervisor',
  'planner',
  'researcher',
  'writer',
  'reviewer',
  'critic',
  'fact_checker',
  'analyst',
  'custom',
]

function isAgentRole(value: string): value is AgentRole {
  return (AGENT_ROLES as string[]).includes(value)
}

/**
 * The provider keys one agent runs on (B-M1, failover): the full ordered
 * candidate list from the shared run-key helper
 * (`src/lib/workflow/runKey.ts`, Lane A) — caller BYOK > agent-saved >
 * stored for the agent's provider > other stored keys in preset order —
 * with the env keys as the tail of the chatCompletion chain, never in
 * this list. Guests get no stored/agent lookup — only an explicit caller
 * key — because there is no user row to read keys from. The plaintext
 * keys live only in this call: decrypted by the helper, handed back as
 * AgentKeys, and never logged, persisted, or put in a message.
 */
export async function resolveRunAgentKeys(
  agent: Agent | null | undefined,
  userId: string,
  callerKey?: AgentKey,
): Promise<AgentKey[]> {
  const { resolveRunAgentKeys: resolveKeys } = await import('@/lib/workflow/runKey')
  const db = await getDb()
  // The orchestrator's guest rule (M15, preserved): a guest resolves no
  // stored or agent-saved key — only an explicit caller key for this
  // run. The shared helper allows an agent-saved key for guests (the
  // fresh-run path's old block did), so the rule lives here, at the
  // orchestrator boundary, not in the helper. The caller key is
  // returned untouched, exactly as the old inline resolver did.
  if (userId === 'guest') {
    return callerKey?.key ? [callerKey] : []
  }
  try {
    return await resolveKeys(db, userId, agent, callerKey)
  } catch (error) {
    // Merge-time preservation of the orchestrator's old behaviour: a
    // corrupt key saved on the agent falls through to the stored keys
    // instead of aborting the run (the old inline resolver caught the
    // decrypt failure and continued). The shared helper throws a 502
    // for that case — the fresh-run path's behaviour, kept there — so
    // here, and only here, re-resolve with the agent-saved key removed.
    // Any other error propagates untouched.
    if (error instanceof Error && error.message.includes('could not be decrypted')) {
      const agentWithoutKey = agent ? { ...agent, userApiKey: undefined } : agent
      return resolveKeys(db, userId, agentWithoutKey, callerKey)
    }
    throw error
  }
}

/**
 * The provider key one agent runs on (M15 follow-up): the key saved on
 * that agent, else the key the user stored for the agent's provider,
 * else — when the agent names no provider — the first stored key in
 * preset order. This is Lane A's `resolveNodeAgentKey` order
 * (orchestrator.ts), shared here so the supervisor, team loop, and
 * critic/retry paths resolve exactly the way `runNodeExecution` does
 * instead of each inventing its own order. (Post-merge the two copies
 * should be consolidated to this one export.)
 *
 * An explicitly passed caller key (e.g. the run's BYOK key) wins over
 * everything, the same caller-first order `runWorkflow` uses. Guests
 * get no stored/agent lookup — only an explicit caller key — because
 * there is no user row to read keys from. The plaintext key lives only
 * in this call: it is decrypted here, handed back as an AgentKey, and
 * never logged, persisted, or put in a message. A corrupt agent key
 * falls through to the stored keys instead of aborting the run.
 *
 * Failover (B-M1): this is list[0] of `resolveRunAgentKeys` above — the
 * first candidate. Callers that fail over use the list, not this.
 */
export async function resolveRunAgentKey(
  agent: Agent | null | undefined,
  userId: string,
  callerKey?: AgentKey,
): Promise<AgentKey | undefined> {
  const list = await resolveRunAgentKeys(agent, userId, callerKey)
  return list[0]
}

/**
 * Pure match over an already-loaded list of the caller's agents.
 * Returns null when nothing matches; the caller turns that into the
 * honest error. Kept pure so unit tests can exercise every branch
 * without a database.
 */
export function pickTeammate(agents: Agent[], ref: string): Agent | null {
  const trimmed = ref.trim()
  if (!trimmed) return null
  if (ObjectId.isValid(trimmed)) {
    const byId = agents.find((agent) => String(agent._id) === trimmed)
    if (byId) return byId
  }
  if (isAgentRole(trimmed)) {
    const byRole = agents.find((agent) => agent.role === trimmed)
    if (byRole) return byRole
  }
  const byName = agents.find((agent) => agent.name === trimmed)
  if (byName) return byName
  const lower = trimmed.toLowerCase()
  return agents.find((agent) => agent.name.toLowerCase() === lower) ?? null
}

/**
 * Resolve a teammate reference (agent id, role, or name) to an agent the
 * caller owns. Throws when the reference names no agent of theirs.
 */
export async function resolveTeammate(
  db: Db,
  userId: string,
  ref: string,
): Promise<Agent> {
  const trimmed = (ref ?? '').trim()
  if (!trimmed) {
    throw new Error(
      'Teammate reference is empty: name an agent by id, role, or name.',
    )
  }
  // M15 follow-up, verified 2026-11-24: this projection stays. The key
  // path does not need the teammate's saved key — teamAsk answers the
  // reply with the run's key (input.agentKey) and reads only
  // systemPrompt/maxTokenBudget/model/name off the resolved teammate —
  // so stripping userApiKey here removes nothing any caller consumes.
  const agents = (await db
    .collection('agents')
    .find({ userId }, { projection: { userApiKey: 0 } })
    .toArray()) as unknown as Agent[]
  const agent = pickTeammate(agents, trimmed)
  if (!agent) {
    throw new Error(
      `Teammate "${trimmed}" does not exist or is not yours. Name one of your agents by id, role, or name.`,
    )
  }
  return agent
}
