/**
 * Live chat between two whole agents (Job 3, Phase 2 — Lane E, C1–C7).
 *
 * The user picks exactly two of their own agents + a task. Each turn is
 * a Phase 1 call (frozen J1): the speaking agent's WHOLE graph runs via
 * `runWorkflow` with `agentCall: { depth: 1, parentRunId: <chat run id> }`
 * (the chat is depth 0; a nested ask inside the speaker's graph runs at
 * depth 2, still allowed), the transcript (blackboard) threads in as
 * `history` turns, and the turn-format instructions ride with the turn
 * input the way the greeting instruction does — NEVER by rewriting the
 * speaker's `systemPrompt`.
 *
 * Shape decision (U2, measured 2026-11-27 — see lane-e-notes.md): the
 * whole-graph shape FITS. Three measured turns against a real support
 * graph: 2.64 s / 1.55 s / 2.47 s (mean 2.22 s, max 2.64 s); a 10-turn
 * chat projects to ~22 s against the 60 s route budget, max single LLM
 * step 1.52 s against the 48 s chain deadline. The single-turn fallback
 * is NOT built — C1 allows it only when whole-graph turns do not fit,
 * and they do.
 *
 * The conversation itself goes through `runTeamConversation` with deps
 * (teamLoop.ts is read-only reference — its rails are reused, not
 * rewritten): caps default 10 exchanges / 5 minutes (J4), done
 * detection is the frozen `parseTeamTurn` (C3), every turn persists via
 * the existing message bus with `parentMessageId` threading, and the
 * run record carries one step per turn (type `'team'`, as the
 * orchestrator already does for team runs) (C4). Per-speaker keys
 * follow teamLoop M15: each speaker resolves its own agent key, the
 * run's caller key winning when passed (C5) — `runWorkflow` resolves
 * the speaker's own chain when no caller key is given (D2). A provider
 * 429 mid-chat retries at most twice with backoff, then stops the
 * chat honestly (C7, amended A13 — the retry is bounded by the single
 * policy cap, never an unbounded loop).
 *
 * How the turn knows who is speaking: `runTeamConversation` builds
 * each turn's system prompt from the current speaker (roster line
 * `- Name (id: …) — you`). The `complete` dep parses that marker to
 * find the speaker's agent id. The marker is deterministic output of
 * `buildTeamSystemPrompt` in this repo; if it ever stops matching, the
 * turn fails honestly (`complete` returns ok:false) instead of running
 * the wrong agent's graph — fail-closed, never a misattributed turn.
 */

import { getDb } from '@/lib/mongo/mongo'
import { ObjectId } from 'mongodb'
import type { AgentKey, CompletionResult, InferenceFailure } from '@/lib/llm'
import { runWorkflow, type RunWorkflowResult } from '@/lib/workflow/runWorkflow'
import type { HistoryTurn } from '@/lib/workflow/nodeRunner'
import { toStoredSteps, type StepLike, type StoredStep } from '@/lib/mongo/workflowRun'
import { runTeamConversation, DEFAULT_TEAM_MAX_EXCHANGES, DEFAULT_TEAM_TIME_BUDGET_MS, type TeamLoopDeps } from './teamLoop'
import { TEAM_TURN_FORMAT_INSTRUCTIONS } from './teamTurn'
import type { TeamAgent, TeamRunStatus, TeamTranscriptEntry } from './teamTypes'
import type { Agent } from '@/lib/mongo/agent'

export const DEFAULT_CHAT_MAX_EXCHANGES = DEFAULT_TEAM_MAX_EXCHANGES
export const DEFAULT_CHAT_TIME_BUDGET_MS = DEFAULT_TEAM_TIME_BUDGET_MS

/** History turns kept per chat turn (Job 2 D3 rule, same as /api/execute). */
const MAX_CHAT_HISTORY_TURNS = 10
const MAX_CHAT_HISTORY_TURN_CHARS = 4000

export type AgentChatOptions = {
  userId: string
  /** Exactly two agent ids, lead first. Both must belong to `userId`. */
  agentIds: [string, string] | string[]
  /** The task the two agents work on. */
  task: string
  /** Hard turn cap (default 10, never unbounded). */
  maxExchanges?: number
  /** Per-chat time budget in ms (default 300_000, 5 minutes). */
  timeBudgetMs?: number
  /** Caller BYOK key: wins over each speaker's own key (M15). */
  agentKey?: AgentKey
  /** Retrieval breadth for RAG nodes in the speakers' graphs (H18). */
  topK?: number
}

/** One whole-graph turn call, as the engine made it. */
export type AgentChatTurnCall = {
  agentId: string
  agentName: string
  /** Wall-clock seconds for this turn's `runWorkflow` call. */
  seconds: number
  /** Trace-visible `llm` steps in this turn (a lower bound on LLM calls). */
  llmCalls: number
  /** The speaker's `workflow_runs` row id for this turn, when recorded. */
  runId?: string
  ok: boolean
  error?: string
}

export type AgentChatResult = {
  runId: string
  status: TeamRunStatus
  finalText: string
  exchanges: number
  messagesCreated: number
  note?: string
  failureDetail?: string
  transcript: TeamTranscriptEntry[]
  /** One entry per exchange, in order — the Phase 1 calls the chat made. */
  turnCalls: AgentChatTurnCall[]
  /** Trace-visible LLM calls across all turns (lower bound, see above). */
  llmCalls: number
  /** Stored run steps (one per turn, type 'team'), as written on the run row. */
  steps: StoredStep[]
  durationMs: number
  /** True when a provider 429 ended the chat (C7 honest stop). */
  rateLimited?: boolean
}

/** What a turn runner returns (the `runWorkflow` result, trimmed). */
export type AgentChatTurnResult = {
  ok: boolean
  output: string
  error?: string
  failures?: InferenceFailure[]
  trace?: RunWorkflowResult['trace']
  runId?: string
  provider?: string | null
  model?: string | null
}

export type AgentChatDeps = {
  /** Run one speaker's whole graph. Defaults to the real `runWorkflow`. */
  runTurn?: (args: {
    userId: string
    agentId: string
    input: string
    history: HistoryTurn[]
    chatRunId: string
    /** Frozen J1: `{ depth: 1, parentRunId: <chat run id> }` — passed
     * through so tests can assert the Phase 1 call shape directly. */
    agentCall: { depth: number; parentRunId: string }
    agentKey?: AgentKey
    topK?: number
  }) => Promise<AgentChatTurnResult>
  /** Persist one bus message. Defaults to `runTeamConversation`'s default (`createMessage`). */
  persist?: TeamLoopDeps['persist']
  /** Load the two agents (ownership-checked). Defaults to a `userId`-scoped DB load. */
  loadAgents?: (userId: string, ids: string[]) => Promise<Array<TeamAgent | null>>
  /** True when the chat run was cancelled. Defaults to reading the chat run row. */
  isCancelled?: () => Promise<boolean>
}

/**
 * Parse the speaking agent's id out of a team turn's system prompt.
 * `buildTeamSystemPrompt` marks the current speaker's roster line with
 * `— you`: `- Name (id: <id>[, role: <role>]) — you`. Returns null when
 * the marker is absent — the caller fails the turn honestly.
 */
export function parseChatSpeakerId(system: string): string | null {
  const match = /\(id:\s*([^,)]+)[^)]*\)\s*—\s*you/.exec(system ?? '')
  const id = match?.[1]?.trim()
  return id ? id : null
}

/** True when a failure detail names a provider rate limit (429 / quota). */
export function isRateLimitFailure(failureDetail: string | undefined): boolean {
  if (!failureDetail) return false
  return /429|rate.?limit|quota|too many requests/i.test(failureDetail)
}

async function defaultLoadAgents(userId: string, ids: string[]): Promise<Array<TeamAgent | null>> {
  const db = await getDb()
  const validIds = ids.filter((id) => ObjectId.isValid(id))
  const rows =
    validIds.length > 0
      ? ((await db
          .collection('agents')
          .find(
            { _id: { $in: validIds.map((id) => new ObjectId(id)) }, userId },
            // No userApiKey projection here either way: the engine never
            // needs key material — runWorkflow resolves each speaker's
            // own chain at call time (D2).
            { projection: { userApiKey: 0 } },
          )
          .toArray()) as unknown as Agent[])
      : []
  const byId = new Map(rows.map((row) => [String(row._id), row]))
  return ids.map((id) => {
    const row = byId.get(id)
    if (!row) return null
    return {
      id: String(row._id),
      name: row.name,
      role: row.role,
      systemPrompt: row.systemPrompt,
      model: row.model,
      maxTokenBudget: row.maxTokenBudget,
    }
  })
}

async function defaultRunTurn(args: {
  userId: string
  agentId: string
  input: string
  history: HistoryTurn[]
  chatRunId: string
  agentCall: { depth: number; parentRunId: string }
  agentKey?: AgentKey
  topK?: number
}): Promise<AgentChatTurnResult> {
  const db = await getDb()
  const result = await runWorkflow({
    db,
    userId: args.userId,
    agentId: args.agentId,
    input: args.input,
    history: args.history,
    // J1: the chat is depth 0, so this turn's call runs at depth 1; a
    // nested ask inside the speaker's graph runs at depth 2 (allowed),
    // and a fourth nested call is refused by checkAgentCallAllowed.
    // parentRunId is the chat run id: the speaker's row links back here.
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

/**
 * Run a live chat between two whole agents. Never throws for a bad turn,
 * a dead provider, or a hit rail — it returns a result whose status says
 * honestly what happened (same contract as `runTeamConversation`).
 * Throws only before the chat starts: bad agent list, or an agent that
 * does not exist / does not belong to the caller ('Agent not found' —
 * no name is ever leaked for another user's agent).
 */
export async function runAgentChat(
  options: AgentChatOptions,
  deps: AgentChatDeps = {},
): Promise<AgentChatResult> {
  const startedAt = Date.now()
  const ids = [...options.agentIds]
  if (ids.length !== 2 || !ids[0]?.trim() || !ids[1]?.trim() || ids[0] === ids[1]) {
    throw new Error('A chat needs exactly two different agents.')
  }
  if (!options.task?.trim()) {
    throw new Error('A chat needs a task for the two agents to work on.')
  }
  const task = options.task.trim()

  // Ownership first, before any run row exists: both agents must be the
  // caller's own. Unknown, deleted, or another user's agent fails
  // honestly here — never a silent substitute.
  const loaded = await (deps.loadAgents ?? defaultLoadAgents)(options.userId, ids)
  const first = loaded[0]
  const second = loaded[1]
  if (!first || !second) {
    throw new Error('Agent not found')
  }
  const team: TeamAgent[] = [first, second]

  // ── The chat run row (owned here, like `orchestrate` owns its rows) ──
  // A chat has no workflow graph: `workflow` is null and `mode` is
  // 'chat'. The runs API only reads `steps`/`output` off the row, so a
  // null workflow is safe there; resume refuses non-sequential runs.
  const db = await getDb()
  const now = new Date()
  const inserted = await db.collection('workflow_runs').insertOne({
    userId: options.userId,
    agentId: team[0].id,
    agentName: team[0].name,
    workflow: null,
    input: { text: task },
    status: 'running' as const,
    mode: 'chat',
    startedAt: now,
    createdAt: now,
    metadata: { mode: 'chat', agentIds: [team[0].id, team[1].id] },
    steps: [],
  })
  const chatRunId = String(inserted.insertedId)

  const runTurn = deps.runTurn ?? defaultRunTurn
  const isCancelled =
    deps.isCancelled ??
    (async () => {
      try {
        const row = await db.collection('workflow_runs').findOne({
          _id: new ObjectId(chatRunId),
          userId: options.userId,
        })
        return (row as { status?: string } | null)?.status === 'cancelled'
      } catch {
        return false
      }
    })

  // The transcript mirror for `history`: every finished turn, in order.
  // Roles are relative to the CURRENT speaker (own turns 'assistant',
  // the other's 'user') — assigned at thread time, not at append time.
  const turnLog: Array<{ speakerId: string; text: string }> = []
  const turnCalls: AgentChatTurnCall[] = []

  /**
   * One speaker's turn, through the Phase 1 call. `runTeamConversation`
   * supplies the turn prompt (task + transcript + pending question);
   * this dep adds the roster + the frozen turn-format instructions to
   * the INPUT (never to the speaker's systemPrompt — runWorkflow uses
   * the agent's own prompt as stored) and threads the transcript
   * mirror in as `history` turns.
   */
  const complete: NonNullable<TeamLoopDeps['complete']> = async (args) => {
    const speakerId = parseChatSpeakerId(args.system)
    if (!speakerId) {
      return {
        ok: false,
        text: '',
        model: null,
        provider: null,
        failures: [
          {
            provider: 'chat',
            message: 'Could not identify the speaking agent for this turn.',
          },
        ],
      } satisfies CompletionResult
    }
    const speaker = team.find((agent) => agent.id === speakerId)
    if (!speaker) {
      return {
        ok: false,
        text: '',
        model: null,
        provider: null,
        failures: [
          {
            provider: 'chat',
            message: 'The speaking agent is not one of the two agents in this chat.',
          },
        ],
      } satisfies CompletionResult
    }
    const other = team.find((agent) => agent.id !== speakerId) ?? team[1]
    const history: HistoryTurn[] = turnLog
      .slice(-MAX_CHAT_HISTORY_TURNS)
      .map((turn) => ({
        role: turn.speakerId === speakerId ? 'assistant' : 'user',
        text: turn.text.slice(0, MAX_CHAT_HISTORY_TURN_CHARS),
      }))
    const rosterBlock = [
      'You are speaking with one other agent in this chat:',
      `- ${other.name} (id: ${other.id}${other.role ? `, role: ${other.role}` : ''})`,
    ].join('\n')
    const input = [args.prompt, '', rosterBlock, '', TEAM_TURN_FORMAT_INSTRUCTIONS].join('\n')

    const turnStartedAt = Date.now()
    let result: AgentChatTurnResult
    try {
      result = await runTurn({
        userId: options.userId,
        agentId: speakerId,
        input,
        history,
        chatRunId,
        // Frozen J1: depth 1, parent is the chat run.
        agentCall: { depth: 1, parentRunId: chatRunId },
        // M15: the loop resolved this speaker's key (own agent key
        // first, caller key winning when passed) — hand it to the
        // whole-graph call so the speaker runs on the same key its
        // single turn would have used.
        agentKey: args.agentKey ?? options.agentKey,
        ...(options.topK !== undefined ? { topK: options.topK } : {}),
      })
    } catch (error) {
      // A throwing turn runner ends the chat honestly (failed), never
      // a thrown chat and never a fabricated turn.
      const message = error instanceof Error ? error.message : 'The agent could not answer.'
      turnCalls.push({
        agentId: speakerId,
        agentName: speaker.name,
        seconds: (Date.now() - turnStartedAt) / 1000,
        llmCalls: 0,
        ok: false,
        error: message,
      })
      return {
        ok: false,
        text: '',
        model: null,
        provider: null,
        failures: [{ provider: 'chat', message }],
      } satisfies CompletionResult
    }
    const seconds = (Date.now() - turnStartedAt) / 1000
    const llmCalls = (result.trace ?? []).filter((step) => step.type === 'llm').length
    turnCalls.push({
      agentId: speakerId,
      agentName: speaker.name,
      seconds,
      llmCalls,
      ...(result.runId ? { runId: result.runId } : {}),
      ok: result.ok,
      ...(result.ok ? {} : { error: result.error ?? 'The agent could not answer.' }),
    })
    if (result.ok && result.output.trim()) {
      turnLog.push({ speakerId, text: result.output.slice(0, MAX_CHAT_HISTORY_TURN_CHARS) })
    }
    if (!result.ok) {
      // A 429's HTTP status rides on the failure object, not in its
      // message — and the loop renders `provider: message` into the
      // failure detail. Stamp the status into the message so the
      // rate-limit stop stays visible (and detectable) downstream;
      // the status is real provider data, not invented text.
      const failures = (
        result.failures ?? [
          {
            provider: 'chat',
            message: result.error ?? 'The agent could not answer.',
          },
        ]
      ).map((failure) =>
        failure.status === 429 && !/429/.test(failure.message)
          ? { ...failure, message: `${failure.message} (HTTP 429)` }
          : failure,
      )
      return {
        ok: false,
        text: '',
        model: result.model ?? null,
        provider: result.provider ?? null,
        failures,
      } satisfies CompletionResult
    }
    return {
      ok: true,
      text: result.output,
      model: result.model ?? null,
      provider: result.provider ?? null,
      ...(result.failures ? { failures: result.failures } : {}),
    } satisfies CompletionResult
  }

  const teamResult = await runTeamConversation(
    {
      userId: options.userId,
      workflowId: chatRunId,
      workflowRunId: chatRunId,
      task,
      team,
      maxExchanges: options.maxExchanges,
      timeBudgetMs: options.timeBudgetMs,
      ...(options.agentKey ? { agentKey: options.agentKey } : {}),
    },
    { complete, persist: deps.persist, isCancelled },
  )

  // C7 (amended, A13): a 429 ends the chat with a plain-words
  // rate-limit note after at most two bounded retries (the team loop
  // retries the failed turn up to the policy cap, then stops — never an
  // unbounded loop). The transcript is preserved below.
  const rateLimited = teamResult.status === 'failed' && isRateLimitFailure(teamResult.failureDetail)
  const note = rateLimited
    ? 'The chat stopped: the inference provider rate limit was reached (429), so the conversation could not continue. The conversation so far is preserved below — this is not a completed chat.'
    : teamResult.note

  // C4 (engine half): one step per turn, type 'team', in transcript
  // order — the same mapping the orchestrator uses for team runs, with
  // the real per-turn duration (the loop has one turn call per
  // exchange, in the same order as the transcript entries).
  const steps: StepLike[] = teamResult.transcript.map((entry, i) => ({
    nodeId: entry.messageId ?? `chat-turn-${i + 1}`,
    name: entry.fromName,
    type: 'team',
    status: 'ok' as const,
    summary: entry.text,
    durationMs: turnCalls[i] ? Math.round(turnCalls[i].seconds * 1000) : 0,
  }))
  let storedSteps: StoredStep[] = []
  try {
    storedSteps = toStoredSteps(steps)
  } catch {
    storedSteps = []
  }
  const durationMs = Date.now() - startedAt
  const storedStatus =
    teamResult.status === 'completed'
      ? 'completed'
      : teamResult.status === 'cancelled'
        ? 'cancelled'
        : 'failed'
  // Merge R5: the real LLM-call count, stored on the run row so the
  // sandbox poll (and the run view) can show a measured number.
  const llmCallsTotal = turnCalls.reduce((sum, call) => sum + call.llmCalls, 0)

  // Recording must never stop a run: the result is already computed.
  await db
    .collection('workflow_runs')
    .updateOne(
      { _id: new ObjectId(chatRunId), userId: options.userId },
      {
        $set: {
          status: storedStatus,
          output: {
            text: teamResult.finalText,
            transcript: teamResult.transcript,
            llmCalls: llmCallsTotal,
            ...(teamResult.status === 'completed'
              ? {}
              : { error: note ?? 'Chat did not complete.', status: teamResult.status }),
          },
          finishedAt: new Date(),
          durationMs,
          steps: storedSteps,
        },
      },
    )
    .catch(() => undefined)

  return {
    runId: chatRunId,
    status: teamResult.status,
    finalText: teamResult.finalText,
    exchanges: teamResult.exchanges,
    messagesCreated: teamResult.messagesCreated,
    ...(note ? { note } : {}),
    ...(teamResult.failureDetail ? { failureDetail: teamResult.failureDetail } : {}),
    transcript: teamResult.transcript,
    turnCalls,
    llmCalls: llmCallsTotal,
    steps: storedSteps,
    durationMs,
    ...(rateLimited ? { rateLimited: true } : {}),
  }
}
