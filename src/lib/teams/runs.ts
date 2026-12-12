/**
 * AgentFlow Teams (AF-015): team runs + team chat execution.
 *
 * A team run is a member starting a team agent. The graph itself runs
 * exactly as a personal run does — through `runWorkflow` — with one
 * deliberate difference: it runs as the AGENT OWNER (the agent's
 * `userId`), not as the member who clicked run. That is the only way
 * the engine can run it at all: `loadRunnableAgent` scopes the agent
 * to its owner, and the agent's key chain belongs to the owner. The
 * team-visible record (`team_runs`) is what attributes the run to the
 * member who started it (`startedBy`); the engine's own
 * `workflow_runs` row stays owned by the agent owner, as today.
 *
 * A team chat reuses the existing agent-to-agent chat plumbing
 * (`runAgentChat`, agentChat.ts) instead of rebuilding it: the chat is
 * the same two-whole-agents live chat, with two team-scoped seams
 * passed as deps —
 * - `loadAgents`: loads the two team agents by id (team membership was
 *   already checked by the handler; the engine's own-ownership load
 *   would refuse a teammate's agent, so it cannot be used here).
 * - `runTurn`: one speaker's whole-graph turn, run as THAT speaker's
 *   owner (same reason as a team run). The mapping back to
 *   AgentChatTurnResult is copied from agentChat's defaultRunTurn, so
 *   the loop sees exactly the shape it already handles.
 * The chat run row inside runAgentChat is owned by the starter, and the
 * transcript is copied onto the `team_runs` row so every member can
 * read it. Nothing in agentChat.ts, runWorkflow.ts, or the orchestrator
 * was edited for this — both entry points already accept these deps.
 *
 * Nested asks (req 4) need no extra code: a team agent's graph that
 * asks a second agent runs through the existing ask-an-agent step, and
 * the step's stored `askedAgent` {agentId, agentName, runId} is copied
 * onto the team run's steps verbatim, so the parent run shows the
 * nested run's name, answer, and link. Depth cap (2) and the self-call
 * refusal are the engine's own guards (agentCall.ts) and apply here
 * unchanged. One honest boundary, documented where it bites: a nested
 * ask resolves the callee against the CALLER agent owner's userId (the
 * engine's rule), so a team agent can only ask agents its owner owns —
 * a teammate's personal agent is refused honestly, never run.
 */

import { ObjectId, type Db } from 'mongodb'

import { getDb } from '@/lib/mongo/mongo'
import { toStoredSteps } from '@/lib/mongo/workflowRun'
import { runWorkflow } from '@/lib/workflow/runWorkflow'
import { runAgentChat, type AgentChatResult, type AgentChatTurnResult } from '@/lib/orchestration/agentChat'
import type { TeamAgent } from '@/lib/orchestration/teamTypes'
import type { HistoryTurn } from '@/lib/workflow/nodeRunner'

import type { TeamAgentDoc, TeamRun, TeamRunStatus } from './types'
import { TeamAccessError } from './members'

/** Load a team agent by id, or 404 with no name leaked. */
async function loadTeamAgent(db: Db, teamId: string, agentId: string): Promise<TeamAgentDoc> {
  if (!ObjectId.isValid(agentId)) {
    throw new TeamAccessError(404, 'Agent not found.')
  }
  const agent = (await db.collection('agents').findOne({ _id: new ObjectId(agentId) })) as unknown as TeamAgentDoc | null
  if (!agent || agent.teamId !== teamId) {
    throw new TeamAccessError(404, 'Agent not found.')
  }
  return agent
}

function asTeamAccessError(error: unknown): TeamAccessError {
  if (error instanceof TeamAccessError) return error
  const status = (error as { status?: unknown } | null)?.status
  const message = error instanceof Error ? error.message : 'The agent could not run.'
  if (typeof status === 'number' && status >= 400 && status < 600) {
    return new TeamAccessError(status, message)
  }
  return new TeamAccessError(500, message)
}

export type StartTeamRunInput = {
  teamId: string
  agentId: string
  input: string
  startedBy: string
}

export type StartTeamRunResult = {
  teamRun: TeamRun
  /** The engine's result, trimmed to what the response needs. */
  output: string
  ok: boolean
  error?: string
}

/**
 * Run a team agent as its owner, and record the team-visible run.
 * Throws TeamAccessError (404 unknown / wrong-team agent; the run's own
 * failure status when the engine refuses it, e.g. paused agent 403).
 */
export async function startTeamRun(db: Db, input: StartTeamRunInput): Promise<StartTeamRunResult> {
  const agent = await loadTeamAgent(db, input.teamId, input.agentId)
  let result: Awaited<ReturnType<typeof runWorkflow>>
  try {
    result = await runWorkflow({
      db,
      // Runs as the agent owner (see header) — the member's id never
      // reaches the engine, so a member can never run someone else's
      // personal agent through this path.
      userId: agent.userId,
      agentId: input.agentId,
      input: input.input,
    })
  } catch (error) {
    throw asTeamAccessError(error)
  }

  const now = new Date()
  const status: TeamRunStatus = result.ok ? 'success' : 'failed'
  const steps = toStoredSteps(result.trace ?? [])
  const inserted = await db.collection('team_runs').insertOne({
    teamId: input.teamId,
    kind: 'run' as const,
    agentId: input.agentId,
    agentName: agent.name,
    startedBy: input.startedBy,
    input: input.input,
    ...(result.runId ? { runId: result.runId } : {}),
    output: result.output ?? '',
    status,
    steps,
    ...(result.ok ? {} : { note: result.error ?? 'The run failed.' }),
    createdAt: now,
    finishedAt: now,
  })
  const teamRun: TeamRun = {
    _id: String(inserted.insertedId),
    teamId: input.teamId,
    kind: 'run',
    agentId: input.agentId,
    agentName: agent.name,
    startedBy: input.startedBy,
    input: input.input,
    ...(result.runId ? { runId: result.runId } : {}),
    output: result.output ?? '',
    status,
    steps,
    ...(result.ok ? {} : { note: result.error ?? 'The run failed.' }),
    createdAt: now,
    finishedAt: now,
  }
  return {
    teamRun,
    output: result.output ?? '',
    ok: result.ok,
    ...(result.ok ? {} : { error: result.error ?? 'The run failed.' }),
  }
}

export type StartTeamChatInput = {
  teamId: string
  agentId: string
  secondAgentId: string
  task: string
  startedBy: string
}

export type StartTeamChatResult = {
  teamRun: TeamRun
  status: AgentChatResult['status']
  finalText: string
  exchanges: number
  transcript: AgentChatResult['transcript']
  note?: string
}

/**
 * Chat between two team agents, started by a member. Reuses runAgentChat
 * (see header); the team run row carries the transcript for the team.
 * Throws TeamAccessError (404 unknown / wrong-team agent; 400 for a
 * chat with itself or a missing task).
 */
export async function startTeamChat(db: Db, input: StartTeamChatInput): Promise<StartTeamChatResult> {
  if (input.agentId === input.secondAgentId) {
    throw new TeamAccessError(400, 'An agent cannot chat with itself.')
  }
  const first = await loadTeamAgent(db, input.teamId, input.agentId)
  const second = await loadTeamAgent(db, input.teamId, input.secondAgentId)

  // Team-scoped seams for runAgentChat (see header). The owners map is
  // loaded once here so each turn runs as its speaker's owner.
  const owners = new Map<string, string>([
    [input.agentId, first.userId],
    [input.secondAgentId, second.userId],
  ])
  const toTeamAgent = (agent: TeamAgentDoc): TeamAgent => ({
    id: String(agent._id),
    name: agent.name,
    ...(agent.role ? { role: agent.role } : {}),
    ...(agent.systemPrompt ? { systemPrompt: agent.systemPrompt } : {}),
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.maxTokenBudget !== undefined ? { maxTokenBudget: agent.maxTokenBudget } : {}),
  })
  const loadAgents = async (_userId: string, ids: string[]): Promise<Array<TeamAgent | null>> => {
    const rows = (await db
      .collection('agents')
      .find({ _id: { $in: ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) } })
      .toArray()) as unknown as TeamAgentDoc[]
    const byId = new Map(rows.map((row) => [String(row._id), row]))
    return ids.map((id) => {
      const row = byId.get(id)
      if (!row || row.teamId !== input.teamId) return null
      return toTeamAgent(row)
    })
  }
  // Mirror of agentChat's defaultRunTurn, except userId is the
  // SPEAKER's owner (a teammate's agent cannot run as the starter).
  const runTurn = async (args: {
    userId: string
    agentId: string
    input: string
    history: HistoryTurn[]
    chatRunId: string
    agentCall: { depth: number; parentRunId: string }
    agentKey?: Parameters<typeof runWorkflow>[0]['agentKey']
    topK?: number
  }): Promise<AgentChatTurnResult> => {
    const ownerId = owners.get(args.agentId)
    if (!ownerId) throw new Error('Agent not found')
    const engineDb = await getDb()
    const result = await runWorkflow({
      db: engineDb,
      userId: ownerId,
      agentId: args.agentId,
      input: args.input,
      history: args.history,
      agentCall: args.agentCall,
      ...(args.agentKey ? { agentKey: args.agentKey } : {}),
      ...(args.topK !== undefined ? { topK: args.topK } : {}),
    })
    return {
      ok: result.ok,
      output: result.output,
      error: result.error,
      failures: result.failures,
      trace: result.trace,
      runId: result.runId,
      provider: result.provider,
      model: result.model,
    }
  }

  let result: AgentChatResult
  try {
    result = await runAgentChat(
      {
        userId: input.startedBy,
        agentIds: [input.agentId, input.secondAgentId],
        task: input.task,
      },
      { loadAgents, runTurn },
    )
  } catch (error) {
    throw asTeamAccessError(error)
  }

  const now = new Date()
  const status: TeamRunStatus = result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'cancelled' : result.status === 'cap-exceeded' ? 'cap-exceeded' : result.status === 'budget-exceeded' ? 'budget-exceeded' : 'failed'
  const inserted = await db.collection('team_runs').insertOne({
    teamId: input.teamId,
    kind: 'chat' as const,
    agentId: input.agentId,
    agentName: first.name,
    secondAgentId: input.secondAgentId,
    secondAgentName: second.name,
    startedBy: input.startedBy,
    input: input.task,
    runId: result.runId,
    output: result.finalText,
    status,
    transcript: result.transcript,
    ...(result.note ? { note: result.note } : {}),
    createdAt: now,
    finishedAt: now,
  })
  const teamRun: TeamRun = {
    _id: String(inserted.insertedId),
    teamId: input.teamId,
    kind: 'chat',
    agentId: input.agentId,
    agentName: first.name,
    secondAgentId: input.secondAgentId,
    secondAgentName: second.name,
    startedBy: input.startedBy,
    input: input.task,
    runId: result.runId,
    output: result.finalText,
    status,
    transcript: result.transcript,
    ...(result.note ? { note: result.note } : {}),
    createdAt: now,
    finishedAt: now,
  }
  return {
    teamRun,
    status: result.status,
    finalText: result.finalText,
    exchanges: result.exchanges,
    transcript: result.transcript,
    ...(result.note ? { note: result.note } : {}),
  }
}
