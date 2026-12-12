/**
 * Conversation loop for team runs (multi-agent, lane A).
 *
 * One agent's turn runs through the existing `chatCompletion` LLM path,
 * with a prompt built from the task + the conversation so far (the shared
 * transcript — the blackboard, visible to the whole team) + shared
 * context. A turn ends in a final answer or a message to a teammate
 * (frozen JSON format, see teamTurn.ts).
 *
 * A message with `requiresResponse` pauses the sender: the recipient
 * runs with the question + conversation + shared context and replies,
 * and the reply returns to the sender, which continues. The loop runs
 * until the task is done or a safety rail stops it:
 *
 *   - hard turn cap per run (default 10 exchanges, configurable per run,
 *     never unbounded);
 *   - per-run time budget, checked before every turn;
 *   - a message is never sent to an agent outside this run's team (the
 *     team is the user's own agents, resolved by the orchestrator — the
 *     same ownership rule as `resolveNodes`).
 *
 * If a rail is hit the run ends honestly with the work so far (status
 * `cap-exceeded` / `budget-exceeded` + a plain-words note), never a fake
 * completion.
 *
 * Every message is persisted through the existing `createMessage()` bus
 * with `parentMessageId` threading and `requiresResponse` — the bus is
 * not replaced or extended.
 *
 * Dependency seams (`TeamLoopDeps`): the live defaults are the real
 * `chatCompletion` / `createMessage` / `contextManager` paths. Tests
 * inject fakes through `deps` to prove cap/budget/parser behaviour with
 * direct calls; those injections are test-only and are never used by the
 * orchestrator.
 */

import { chatCompletion, type AgentKey, type CompletionResult } from '@/lib/llm'
import { buildNoKeyFallbackText, isNoKeyFailure } from '@/lib/workflow/agentCall'
import { getDb } from '@/lib/mongo/mongo'
import { ObjectId } from 'mongodb'
import { createMessage } from './messageBus'
import { getSharedContext, updateSharedContext } from './contextManager'
import {
  DEFAULT_RETRY_POLICY,
  evaluateTaskOutput,
  findCriticAgent,
  isRetryableError,
  waitForBackoff,
} from './evaluator'
import { parseTeamTurn, TEAM_TURN_FORMAT_INSTRUCTIONS, type ParsedTeamTurn } from './teamTurn'
import type { TeamAgent, TeamRunOptions, TeamRunResult, TeamTranscriptEntry } from './teamTypes'
import { resolveRunAgentKey, resolveRunAgentKeys } from './resolveTeammate'
import type { Agent } from '@/lib/mongo/agent'

export const DEFAULT_TEAM_MAX_EXCHANGES = 10
export const DEFAULT_TEAM_TIME_BUDGET_MS = 300_000 // 5 minutes
const DEFAULT_TURN_MAX_TOKENS = 1200

export type TeamLoopDeps = {
  /** LLM turn. Defaults to the real `chatCompletion` chain. */
  complete?: (args: {
    system: string
    prompt: string
    maxTokens: number
    model?: string
    /** The run's key for this turn (M15); the default forwards it. */
    agentKey?: AgentKey
    /** Ordered candidate keys for this turn (B-M1); the default forwards them. */
    agentKeys?: AgentKey[]
    /** Run-scoped dead-key set (B-M5); the default forwards it. */
    deadKeys?: Set<string>
  }) => Promise<CompletionResult>
  /** Persist one bus message. Defaults to the real `createMessage`. */
  persist?: (args: {
    fromAgentId: string
    toAgentId?: string
    parentMessageId?: string
    type: 'task' | 'result'
    text: string
    requiresResponse: boolean
  }) => Promise<{ id: string }>
  /** Read the shared-context summary for turn prompts. */
  readContextText?: () => Promise<string>
  /** Record one agent's contribution in the shared context. */
  recordContribution?: (agentId: string, text: string) => Promise<void>
  /** True when the run was cancelled. Defaults to "never cancelled". */
  isCancelled?: () => Promise<boolean>
}

/**
 * Resolve a teammate reference (agent id, role, or name) against the team
 * roster. Id wins, then exact name (case-insensitive), then role
 * (case-insensitive). Returns null when nobody on the team matches — the
 * caller ends the run with an honest error, never a silent fallback.
 */
export function resolveTeammate(team: TeamAgent[], ref: string): TeamAgent | null {
  const wanted = ref.trim()
  if (!wanted) return null
  const byId = team.find((agent) => agent.id === wanted)
  if (byId) return byId
  const lowered = wanted.toLowerCase()
  const byName = team.find((agent) => agent.name.toLowerCase() === lowered)
  if (byName) return byName
  const byRole = team.find((agent) => (agent.role ?? '').toLowerCase() === lowered)
  return byRole ?? null
}

/** Render the shared transcript as prompt text (the blackboard). */
export function formatTranscript(transcript: TeamTranscriptEntry[]): string {
  if (transcript.length === 0) return '(No conversation yet — you speak first.)'
  return transcript
    .map((entry) => {
      if (entry.kind === 'final') return `${entry.fromName}: ${entry.text}`
      const to = entry.toName ? ` → ${entry.toName}` : ''
      const wait = entry.requiresResponse ? ' (waiting for a reply)' : ''
      return `${entry.fromName}${to}: ${entry.text}${wait}`
    })
    .join('\n')
}

/** System prompt for one agent's turn: its own prompt + team format + roster. */
export function buildTeamSystemPrompt(agent: TeamAgent, team: TeamAgent[]): string {
  const roster = team
    .map(
      (member) =>
        `- ${member.name} (id: ${member.id}${member.role ? `, role: ${member.role}` : ''})${member.id === agent.id ? ' — you' : ''}`,
    )
    .join('\n')
  const base = agent.systemPrompt?.trim()
    ? agent.systemPrompt.trim()
    : `You are ${agent.name}, a helpful agent working on a shared job.`
  return [
    base,
    '',
    `You are ${agent.name}${agent.role ? ` (role: ${agent.role})` : ''}. Your teammates on this job are:`,
    roster,
    '',
    TEAM_TURN_FORMAT_INSTRUCTIONS,
  ].join('\n')
}

/** User prompt for one agent's turn: task + transcript + shared context. */
export function buildTeamUserPrompt(args: {
  task: string
  transcript: TeamTranscriptEntry[]
  sharedContextText: string
  pendingQuestion?: { fromName: string; text: string }
}): string {
  const parts = [
    `Job: ${args.task}`,
    '',
    'Conversation so far (visible to the whole team):',
    formatTranscript(args.transcript),
  ]
  if (args.pendingQuestion) {
    parts.push(
      '',
      `${args.pendingQuestion.fromName} asked you directly: ${args.pendingQuestion.text}`,
      'Answer their question. If you need another teammate\'s help first, message them; otherwise reply with {"kind":"final","text":"<your answer>"}.',
    )
  }
  if (args.sharedContextText.trim()) {
    parts.push('', 'Shared context:', args.sharedContextText.trim())
  }
  return parts.join('\n')
}

type PendingQuestion = {
  askerId: string
  askerName: string
  questionMessageId: string
  questionText: string
}

/**
 * Failure detail in the provider-chain aggregate shape
 * (runWorkflow.ts:874): `provider (status): message`, joined with
 * '; '. The detail — not the wrapper — decides retryability (A8):
 * a 503 / timeout in the detail retries, a pure 400 / 401 does not.
 */
function failureDetailText(completion: CompletionResult): string {
  return (completion.failures ?? [])
    .map(
      (failure) =>
        `${failure.provider}${failure.status ? ` (${failure.status})` : ''}: ${failure.message}`,
    )
    .join('; ')
}

/**
 * Run the team conversation loop. Never throws for a bad turn, an unknown
 * teammate, a dead provider, or a hit rail — it returns a result whose
 * status says honestly what happened.
 */
export async function runTeamConversation(
  options: TeamRunOptions & {
    /**
     * The run's key (e.g. the caller's BYOK key): wins over each
     * speaker's own key resolution (M15, same caller-first order as
     * runWorkflow). When absent each speaker resolves its agent's key.
     * `agentKeys`/`deadKeys` (B-M1/B-M5) share the run's candidate list
     * + dead-key set when the caller passes them; otherwise the list is
     * resolved once per run here and the set is fresh per run.
     */
    agentKey?: AgentKey
    agentKeys?: AgentKey[]
    deadKeys?: Set<string>
  },
  deps: TeamLoopDeps = {},
): Promise<TeamRunResult> {
  const startedAt = Date.now()
  const maxExchanges =
    options.maxExchanges !== undefined && options.maxExchanges > 0
      ? Math.floor(options.maxExchanges)
      : DEFAULT_TEAM_MAX_EXCHANGES
  const timeBudgetMs =
    options.timeBudgetMs !== undefined && options.timeBudgetMs > 0
      ? options.timeBudgetMs
      : DEFAULT_TEAM_TIME_BUDGET_MS

  const transcript: TeamTranscriptEntry[] = []
  const pending: PendingQuestion[] = []
  let messagesCreated = 0
  let exchanges = 0
  let lastMessageId: string | undefined

  const complete = deps.complete ?? (async (args) =>
    chatCompletion({
      agentKey: args.agentKey,
      agentKeys: args.agentKeys,
      deadKeys: args.deadKeys,
      system: args.system,
      prompt: args.prompt,
      maxTokens: args.maxTokens,
      model: args.model,
      temperature: 0.4,
    }))
  const persist =
    deps.persist ??
    (async (args: {
      fromAgentId: string
      toAgentId?: string
      parentMessageId?: string
      type: 'task' | 'result'
      text: string
      requiresResponse: boolean
    }) => {
      const created = await createMessage({
        userId: options.userId,
        workflowId: options.workflowId,
        workflowRunId: options.workflowRunId,
        fromAgentId: args.fromAgentId,
        toAgentId: args.toAgentId,
        parentMessageId: args.parentMessageId,
        type: args.type,
        text: args.text,
        requiresResponse: args.requiresResponse,
      })
      return { id: String(created._id) }
    })
  const readContextText =
    deps.readContextText ??
    (async () => {
      const context = await getSharedContext(options.userId, options.workflowRunId)
      const results = context.intermediateResults ?? {}
      const entries = Object.entries(results)
      if (entries.length === 0) return ''
      return entries.map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n')
    })
  const recordContribution =
    deps.recordContribution ??
    (async (agentId: string, text: string) => {
      await updateSharedContext(options.userId, options.workflowRunId, {
        intermediateResults: { [agentId]: text },
      })
    })
  const isCancelled = deps.isCancelled ?? (async () => false)

  // Critic (R1, A10): resolved once per run — the stored critic /
  // fact_checker agent when one exists, else the built-in default
  // critic (null here; evaluateTaskOutput uses its own system prompt,
  // no agent row needed). A lookup failure degrades to the default
  // critic, never fails the run.
  let critic: Awaited<ReturnType<typeof findCriticAgent>> = null
  try {
    critic = await findCriticAgent(options.userId)
  } catch {
    critic = null
  }

  /**
   * Critic (R1, A10): evaluate a `final` turn ADVISORY — the
   * evaluation is recorded (agent_evaluations + execution_events via
   * evaluateTaskOutput, taskId `turn:<exchange-number>`), never fails
   * the turn. Message turns are inter-agent routing, not content, so
   * they are never evaluated; a turn that never produced text is
   * never evaluated either. The critic call runs on the run's keys
   * (the speaker's candidate list + the shared dead-key set).
   */
  const evaluateFinalTurn = async (
    text: string,
    speakerKeys: AgentKey[],
  ): Promise<void> => {
    if (!text.trim()) return
    try {
      await evaluateTaskOutput(
        options.userId,
        options.workflowRunId,
        `turn:${exchanges}`,
        critic,
        text,
        options.task,
        0,
        {
          agentKey: speakerKeys[0],
          agentKeys: speakerKeys,
          deadKeys: runDeadKeys,
        },
      )
    } catch {
      // Advisory: a failed critic call never fails the turn.
    }
  }

  // M15: one key per speaker, resolved the way runNodeExecution resolves
  // a node agent's key (agent → stored for its provider → first stored),
  // with the run's caller key winning when one was passed. TeamAgent
  // carries no key fields, so the speaker's agent doc is loaded by id
  // (once per speaker per run, cached) — the orchestrator's TeamAgent
  // projection strips the key either way. A speaker that cannot be
  // loaded still runs on the first stored key, never env-only by
  // accident of a missing row.
  const speakerKeyCache = new Map<string, AgentKey | undefined>()
  const speakerKeysCache = new Map<string, AgentKey[]>()
  // B-M1/B-M5: ONE dead-key set for the whole team run, shared across
  // every speaker's turn (a 401'd key stays dead for the run). A
  // run-level set passed in wins; otherwise it is fresh per run.
  const runDeadKeys: Set<string> = options.deadKeys ?? new Set<string>()
  const speakerKeyId = (key: AgentKey): string =>
    `${key.provider.trim().toLowerCase()}:${key.key.slice(-4)}`
  const resolveSpeakerKey = async (
    speaker: TeamAgent,
  ): Promise<AgentKey | undefined> => {
    if (options.agentKey?.key) return options.agentKey
    if (speakerKeyCache.has(speaker.id)) return speakerKeyCache.get(speaker.id)
    let key: AgentKey | undefined
    try {
      let doc: Agent | null = null
      if (ObjectId.isValid(speaker.id)) {
        const db = await getDb()
        doc = (await db.collection('agents').findOne({
          _id: new ObjectId(speaker.id),
          userId: options.userId,
        })) as unknown as Agent | null
      }
      key = await resolveRunAgentKey(doc, options.userId)
    } catch {
      key = await resolveRunAgentKey(undefined, options.userId).catch(
        () => undefined,
      )
    }
    speakerKeyCache.set(speaker.id, key)
    return key
  }

  /**
   * The speaker's ordered candidate list (B-M1): the speaker's own key
   * first (agent → stored for its provider → first stored, caller key
   * winning when one was passed), then the run-level list behind it,
   * de-duplicated. Cached per speaker per run.
   */
  const resolveSpeakerKeys = async (speaker: TeamAgent): Promise<AgentKey[]> => {
    if (speakerKeysCache.has(speaker.id)) return speakerKeysCache.get(speaker.id)!
    let keys: AgentKey[] = []
    try {
      let doc: Agent | null = null
      if (ObjectId.isValid(speaker.id)) {
        const db = await getDb()
        doc = (await db.collection('agents').findOne({
          _id: new ObjectId(speaker.id),
          userId: options.userId,
        })) as unknown as Agent | null
      }
      keys = await resolveRunAgentKeys(doc, options.userId, options.agentKey)
    } catch {
      keys = await resolveRunAgentKeys(undefined, options.userId, options.agentKey).catch(
        () => [],
      )
    }
    if (options.agentKeys) {
      const seen = new Set(keys.map(speakerKeyId))
      for (const key of options.agentKeys) {
        if (!seen.has(speakerKeyId(key))) {
          seen.add(speakerKeyId(key))
          keys.push(key)
        }
      }
    }
    speakerKeysCache.set(speaker.id, keys)
    return keys
  }

  const finish = (
    result: Omit<TeamRunResult, 'transcript' | 'exchanges' | 'messagesCreated'>,
  ): TeamRunResult => ({ ...result, transcript, exchanges, messagesCreated })

  if (options.team.length === 0) {
    return finish({
      status: 'failed',
      finalText: '',
      note: 'Team run started with no agents — nothing could work on the job.',
    })
  }

  // The lead (first agent) speaks first; turns then pass to whoever was
  // messaged, and a reply returns to the agent that asked. `pending` is
  // the stack of unanswered questions: its top is always the question
  // the current speaker owes an answer to, so a final from the speaker
  // answers that question (when one exists) and only completes the run
  // when nothing is pending.
  let current = options.team[0]

  for (;;) {
    if (await isCancelled()) {
      return finish({
        status: 'cancelled',
        finalText: '',
        note: 'Team run cancelled; the conversation so far is preserved below.',
      })
    }
    if (Date.now() - startedAt >= timeBudgetMs) {
      return finish({
        status: 'budget-exceeded',
        finalText: '',
        note: `Team run stopped: the ${Math.round(timeBudgetMs / 1000)}s time budget was reached after ${exchanges} exchange(s). The work so far is preserved below — this is not a completed job.`,
      })
    }
    if (exchanges >= maxExchanges) {
      return finish({
        status: 'cap-exceeded',
        finalText: '',
        note: `Team run stopped: the cap of ${maxExchanges} exchange(s) was reached. The work so far is preserved below — this is not a completed job.`,
      })
    }

    const sharedContextText = await readContextText().catch(() => '')
    const system = buildTeamSystemPrompt(current, options.team)
    // The question this speaker owes an answer to (stack top), if any.
    const answering = pending[pending.length - 1]
    const prompt = buildTeamUserPrompt({
      task: options.task,
      transcript,
      sharedContextText,
      pendingQuestion: answering
        ? { fromName: answering.askerName, text: answering.questionText }
        : undefined,
    })

    const speakerKeys = await resolveSpeakerKeys(current)
    const completeArgs = {
      system,
      prompt,
      maxTokens: current.maxTokenBudget ?? DEFAULT_TURN_MAX_TOKENS,
      model: current.model,
      agentKey: speakerKeys[0] ?? (await resolveSpeakerKey(current)),
      agentKeys: speakerKeys,
      deadKeys: runDeadKeys,
    }
    // Retries (R2, A10): a transient provider failure retries up to
    // the single policy cap (DEFAULT_RETRY_POLICY.maxRetries = 2),
    // with backoff between attempts; retryability is decided by the
    // failure detail (A8). A non-retryable failure stops at once and
    // the run fails honestly as today. On retry attempts a configured
    // fallback model is honoured. A retried turn that then succeeds is
    // the turn that gets evaluated (retried outputs are re-evaluated).
    let completion = await complete(completeArgs)
    let attempts = 0
    while (
      !completion.ok &&
      attempts < DEFAULT_RETRY_POLICY.maxRetries &&
      isRetryableError(failureDetailText(completion))
    ) {
      attempts += 1
      await waitForBackoff(DEFAULT_RETRY_POLICY.backoffMs)
      const fallbackModel = DEFAULT_RETRY_POLICY.fallbackModel
      completion = await complete({
        ...completeArgs,
        ...(attempts > 0 && fallbackModel && fallbackModel !== current.model
          ? { model: fallbackModel }
          : {}),
      })
    }
    exchanges += 1

    if (!completion.ok) {
      const detail = (completion.failures ?? [])
        .slice(0, 3)
        .map((failure) => `${failure.provider}: ${failure.message}`)
        .join('; ')
      // Lane 5 (five-gaps Item 5): a turn whose agent has no provider
      // key ends the chat honestly instead of dying on the generic
      // failure note. The honest no-key message goes INTO the transcript
      // (persisted through the bus, like any final turn) and names the
      // speaker, so the saved conversation says plainly why it stopped
      // — no crash, no hung turn, no fabricated answer.
      if (isNoKeyFailure(completion.failures)) {
        const message = buildNoKeyFallbackText(current.name, current.id)
        const entry: TeamTranscriptEntry = {
          fromAgentId: current.id,
          fromName: current.name,
          kind: 'final',
          text: message,
          requiresResponse: false,
        }
        const saved = await persist({
          fromAgentId: current.id,
          parentMessageId: lastMessageId,
          type: 'result',
          text: message,
          requiresResponse: false,
        }).catch(() => null)
        if (saved) {
          entry.messageId = saved.id
          lastMessageId = saved.id
          messagesCreated += 1
        }
        transcript.push(entry)
        await recordContribution(current.id, message).catch(() => undefined)
        return finish({
          status: 'failed',
          finalText: '',
          note: `Team run stopped: ${message}`,
          failureDetail: detail || 'No provider key is set.',
        })
      }
      return finish({
        status: 'failed',
        finalText: '',
        note: 'Team run stopped: no inference provider answered this turn, so the conversation could not continue.',
        failureDetail: detail || 'No provider answered.',
      })
    }

    const turn: ParsedTeamTurn = parseTeamTurn(completion.text)
    const answeredQuestion = answering

    if (turn.kind === 'final') {
      const entry: TeamTranscriptEntry = {
        fromAgentId: current.id,
        fromName: current.name,
        toAgentId: answeredQuestion?.askerId,
        toName: answeredQuestion?.askerName,
        kind: 'final',
        text: turn.text,
        requiresResponse: false,
      }
      const saved = await persist({
        fromAgentId: current.id,
        toAgentId: answeredQuestion?.askerId,
        parentMessageId: answeredQuestion?.questionMessageId ?? lastMessageId,
        type: 'result',
        text: turn.text,
        requiresResponse: false,
      }).catch(() => null)
      if (saved) {
        entry.messageId = saved.id
        lastMessageId = saved.id
        messagesCreated += 1
      }
      transcript.push(entry)
      await recordContribution(current.id, turn.text).catch(() => undefined)
      await evaluateFinalTurn(turn.text, speakerKeys)

      if (answeredQuestion) {
        // The reply returns to the asker, which continues its turn.
        pending.pop()
        const asker = options.team.find((agent) => agent.id === answeredQuestion.askerId)
        if (asker) current = asker
        continue
      }
      return finish({ status: 'completed', finalText: turn.text })
    }

    // A message turn: resolve the teammate, or end honestly.
    const recipient = resolveTeammate(options.team, turn.to)
    if (!recipient) {
      return finish({
        status: 'failed',
        finalText: '',
        note: `Team run stopped: ${current.name} tried to message "${turn.to}", but no agent with that id, name, or role is on this team. The message was not sent.`,
      })
    }
    if (recipient.id === current.id) {
      // An agent messaging itself is its own continuing thought: its
      // message text is its answer for this turn.
      const entry: TeamTranscriptEntry = {
        fromAgentId: current.id,
        fromName: current.name,
        kind: 'final',
        text: turn.text,
        requiresResponse: false,
      }
      const saved = await persist({
        fromAgentId: current.id,
        parentMessageId: answeredQuestion?.questionMessageId ?? lastMessageId,
        type: 'result',
        text: turn.text,
        requiresResponse: false,
      }).catch(() => null)
      if (saved) {
        entry.messageId = saved.id
        lastMessageId = saved.id
        messagesCreated += 1
      }
      transcript.push(entry)
      await recordContribution(current.id, turn.text).catch(() => undefined)
      await evaluateFinalTurn(turn.text, speakerKeys)
      if (answeredQuestion) {
        pending.pop()
        const asker = options.team.find((agent) => agent.id === answeredQuestion.askerId)
        if (asker) current = asker
        continue
      }
      return finish({ status: 'completed', finalText: turn.text })
    }

    const entry: TeamTranscriptEntry = {
      fromAgentId: current.id,
      fromName: current.name,
      toAgentId: recipient.id,
      toName: recipient.name,
      kind: 'message',
      text: turn.text,
      requiresResponse: turn.requiresResponse,
    }
    const saved = await persist({
      fromAgentId: current.id,
      toAgentId: recipient.id,
      parentMessageId: answeredQuestion?.questionMessageId ?? lastMessageId,
      type: 'task',
      text: turn.text,
      requiresResponse: turn.requiresResponse,
    }).catch(() => null)
    if (saved) {
      entry.messageId = saved.id
      lastMessageId = saved.id
      messagesCreated += 1
    }
    transcript.push(entry)
    await recordContribution(current.id, turn.text).catch(() => undefined)

    if (turn.requiresResponse) {
      pending.push({
        askerId: current.id,
        askerName: current.name,
        questionMessageId: entry.messageId ?? '',
        questionText: turn.text,
      })
    }
    // Without requiresResponse the stack is unchanged: the recipient now
    // speaks next, and if a question is still pending above, the
    // recipient's eventual final answers it (the transcript is shared,
    // so the asker sees it) instead of the run stranding the asker.
    current = recipient
  }
}
